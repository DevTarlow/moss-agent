pub mod discord;
pub mod loader;
pub mod mcp;
pub mod schedules;
pub mod shell;
pub mod web;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::engine::team::{CreateRoomInput, DelegationInput, TeamOrchestrator};
use crate::plugins::discord::{
    ChannelInboundHandler, DiscordRuntime, DISCORD_PLUGIN_NAME,
};
use crate::plugins::loader::{
    discover_plugins_in, plugin_approval_state, plugin_preference_key, DiscoveredPlugin,
    PluginApprovalState, PluginOrigin,
};
use crate::plugins::mcp::{mount_mcp_servers, McpClient, McpServerConfig, MCP_PLUGIN_NAME};
use crate::plugins::schedules::{
    parse_schedule_tasks, ScheduleRunnerFn, SchedulesRuntime, SCHEDULES_PLUGIN_NAME,
};
use crate::plugins::shell::{shell_tool, SHELL_PLUGIN_NAME};
use crate::plugins::web::{web_tools, WEB_PLUGIN_NAME};
use crate::protocol::{BotAccentColor, PermissionPreset, PluginSummary, Settings};
use crate::store::bots::{BotStore, CreateBotInput, DEFAULT_BOT_ID};
use crate::store::secrets::SecretVault;
use crate::store::settings::SettingsStore;
use crate::tools::contract::{ToolDefinition, ToolOutcome};
use crate::tools::core_tools::propose_skill_tool;

pub const TEAM_PLUGIN_NAME: &str = "plugin-team";

struct BuiltinSpec {
    name: &'static str,
    version: &'static str,
    description: &'static str,
    default_enabled: bool,
}

const BUILTINS: &[BuiltinSpec] = &[
    BuiltinSpec {
        name: TEAM_PLUGIN_NAME,
        version: "1.0.0",
        description: "Enables specialist bot delegation (`delegate_work`), silent teammate notes (`note_bot`), and Main Bot team setup (`propose_bot`, `propose_room`).",
        default_enabled: true,
    },
    BuiltinSpec {
        name: SHELL_PLUGIN_NAME,
        version: "1.0.0",
        description: "Adds gated shell command execution (`run_command`) that starts in the active Space folder but can access the host as your user. Every command pauses for your approval, strips secret env vars, and enforces a timeout and output cap.",
        default_enabled: false,
    },
    BuiltinSpec {
        name: WEB_PLUGIN_NAME,
        version: "1.0.0",
        description: "Safe public web fetching (`web_fetch`) and search (`web_search`) with strict SSRF protection, DNS IP pinning, and context-capped plain-text extraction.",
        default_enabled: false,
    },
    BuiltinSpec {
        name: MCP_PLUGIN_NAME,
        version: "1.0.0",
        description: "Connects optional stdio or Streamable HTTP MCP servers as Moss tools, gated by default and reporting estimated schema token cost.",
        default_enabled: false,
    },
    BuiltinSpec {
        name: SCHEDULES_PLUGIN_NAME,
        version: "1.0.0",
        description: "Runs local interval or cron tasks while Moss Agent is open, posting results into dedicated Bot conversations.",
        default_enabled: false,
    },
    BuiltinSpec {
        name: DISCORD_PLUGIN_NAME,
        version: "1.0.0",
        description: "Bridges paired Discord DMs or channels to a Moss Bot or Team Room via native WebSocket and Secret Vault token resolution (deny-by-default sender allowlist).",
        default_enabled: false,
    },
];

pub struct PluginHost {
    user_plugins_dir: PathBuf,
    settings: Arc<SettingsStore>,
    bots: Arc<BotStore>,
    team: Arc<TeamOrchestrator>,
    secrets: Arc<SecretVault>,
    pub discord: Arc<DiscordRuntime>,
    schedule_runner: Mutex<Option<ScheduleRunnerFn>>,
    mounted_tools: Mutex<Vec<(String, ToolDefinition)>>,
    enabled_builtins: Mutex<HashSet<String>>,
    mcp_clients: Mutex<Vec<Arc<McpClient>>>,
    schedules_rt: Mutex<Option<SchedulesRuntime>>,
    reconcile_lock: Mutex<()>,
}

impl PluginHost {
    pub fn new(
        user_plugins_dir: PathBuf,
        settings: Arc<SettingsStore>,
        bots: Arc<BotStore>,
        team: Arc<TeamOrchestrator>,
        secrets: Arc<SecretVault>,
    ) -> Self {
        Self {
            user_plugins_dir,
            settings,
            bots,
            team,
            secrets,
            discord: Arc::new(DiscordRuntime::new()),
            schedule_runner: Mutex::new(None),
            mounted_tools: Mutex::new(Vec::new()),
            enabled_builtins: Mutex::new(HashSet::new()),
            mcp_clients: Mutex::new(Vec::new()),
            schedules_rt: Mutex::new(None),
            reconcile_lock: Mutex::new(()),
        }
    }

    pub async fn set_schedule_runner(&self, runner: ScheduleRunnerFn) {
        *self.schedule_runner.lock().await = Some(runner);
    }

    pub async fn set_channel_handler(&self, handler: ChannelInboundHandler) {
        self.discord.set_handler(handler).await;
    }

    pub fn plugins_dir(&self) -> String {
        self.user_plugins_dir.to_string_lossy().to_string()
    }

    pub fn is_builtin_name(name: &str) -> bool {
        BUILTINS.iter().any(|b| b.name == name)
    }

    pub async fn discover_all(&self) -> Vec<DiscoveredPlugin> {
        let current = self.settings.load().await;
        let mut discovered = Vec::new();
        let mut seen = HashSet::new();

        let mut push_list = |items: Vec<DiscoveredPlugin>| {
            for item in items {
                let key = plugin_preference_key(&item);
                if seen.insert(key) {
                    discovered.push(item);
                }
            }
        };

        push_list(discover_plugins_in(&self.user_plugins_dir, PluginOrigin::User).await);
        for space in &current.spaces {
            let dir = PathBuf::from(&space.path).join(".agents").join("plugins");
            push_list(discover_plugins_in(&dir, PluginOrigin::Space).await);
        }
        discovered
    }

    pub async fn registered_tools(&self, allowed_plugins: Option<&[String]>) -> Vec<ToolDefinition> {
        let tools = self.mounted_tools.lock().await;
        tools
            .iter()
            .filter(|(pname, _)| {
                allowed_plugins
                    .map(|list| list.iter().any(|p| p == pname))
                    .unwrap_or(true)
            })
            .map(|(_, t)| t.clone())
            .collect()
    }

    pub async fn registered_tools_for_bot(
        &self,
        bot_id: Option<&str>,
        allowed_plugins: Option<&[String]>,
    ) -> Vec<ToolDefinition> {
        let caller = self
            .bots
            .get(bot_id.unwrap_or(DEFAULT_BOT_ID))
            .await;
        let is_main = caller.is_some_and(|b| b.is_main);
        self.registered_tools(allowed_plugins)
            .await
            .into_iter()
            .filter(|t| is_main || (t.name != "propose_bot" && t.name != "propose_room"))
            .collect()
    }

    pub async fn prompt_sections(
        &self,
        bot_id: Option<&str>,
        allowed_plugins: Option<&[String]>,
    ) -> Vec<String> {
        let team_enabled = self.enabled_builtins.lock().await.contains(TEAM_PLUGIN_NAME);
        let allowed = allowed_plugins
            .map(|l| l.iter().any(|p| p == TEAM_PLUGIN_NAME))
            .unwrap_or(true);
        if !team_enabled || !allowed {
            return Vec::new();
        }
        let current_id = bot_id.unwrap_or(DEFAULT_BOT_ID);
        let all = self.bots.list().await;
        let teammates: Vec<_> = all
            .into_iter()
            .filter(|b| b.id != current_id && b.archived != Some(true))
            .collect();
        let notes = self.team.inbox.peek(current_id).await;
        let mut blocks = Vec::new();

        if !teammates.is_empty() {
            let mut lines = vec![
                "## Teammate bots you can collaborate with".to_string(),
                "Use `delegate_work` for scoped specialist work or `note_bot` for a quiet heads-up:".to_string(),
            ];
            for b in teammates {
                let role_part = if b.role.is_empty() {
                    String::new()
                } else {
                    format!(" — {}", b.role)
                };
                let preset = match b.permission_preset {
                    PermissionPreset::ReadOnly => "read-only",
                    PermissionPreset::AskWrites => "ask-writes",
                    PermissionPreset::WorkspaceAuto => "workspace-auto",
                };
                lines.push(format!("- `{}` ({}){role_part} [{preset}]", b.id, b.name));
            }
            blocks.push(lines.join("\n"));
        }

        if !notes.is_empty() {
            let mut lines = vec!["## Notes left for you by teammates".to_string()];
            for n in notes {
                lines.push(format!("- From {}: {}", n.from_name, n.note));
            }
            blocks.push(lines.join("\n"));
        }

        if blocks.is_empty() {
            Vec::new()
        } else {
            vec![blocks.join("\n\n")]
        }
    }

    pub async fn sync_channels(&self, settings: &Settings) {
        let bindings = settings.channels.clone().unwrap_or_default();
        self.discord.set_bindings(bindings.clone()).await;
        let has_discord = bindings.iter().any(|b| b.channel_type == "discord");
        let discord_enabled = self.enabled_builtins.lock().await.contains(DISCORD_PLUGIN_NAME);
        if discord_enabled && has_discord {
            let auth_ref = settings
                .plugins
                .as_ref()
                .and_then(|p| p.get(DISCORD_PLUGIN_NAME))
                .and_then(|pref| pref.config.as_ref())
                .and_then(|c| c.get("authRef"))
                .and_then(|v| v.as_str())
                .unwrap_or("env:DISCORD_BOT_TOKEN");
            if let Some(tok) = self.secrets.resolve(Some(auth_ref)) {
                let _ = self.discord.start(tok).await;
            }
        } else {
            self.discord.stop().await;
        }
    }

    pub async fn reconcile(&self, force_reload: bool) -> (Vec<PluginSummary>, String) {
        let _reconcile_guard = self.reconcile_lock.lock().await;
        let current = self.settings.load().await;
        let prefs = current.plugins.clone().unwrap_or_default();
        let discovered = self.discover_all().await;

        let mut next_enabled = HashSet::new();
        for spec in BUILTINS {
            let enabled = prefs
                .get(spec.name)
                .map(|p| p.enabled)
                .unwrap_or(spec.default_enabled);
            if enabled {
                next_enabled.insert(spec.name.to_string());
            }
        }

        // Only tear down MCP / schedules when force-reloading or that specific plugin is disabled.
        if force_reload || !next_enabled.contains(MCP_PLUGIN_NAME) {
            let mut clients = self.mcp_clients.lock().await;
            for c in clients.drain(..) {
                c.close().await;
            }
        }
        if force_reload || !next_enabled.contains(SCHEDULES_PLUGIN_NAME) {
            if let Some(rt) = self.schedules_rt.lock().await.take() {
                rt.stop();
            }
        }
        if !next_enabled.contains(DISCORD_PLUGIN_NAME) {
            self.discord.set_registered(false).await;
        }

        let mut new_tools: Vec<(String, ToolDefinition)> = Vec::new();
        let mut tool_names_by_plugin: HashMap<String, Vec<String>> = HashMap::new();

        if next_enabled.contains(TEAM_PLUGIN_NAME) {
            let team_tools = self.build_team_tools();
            let names = team_tools.iter().map(|t| t.name.clone()).collect();
            tool_names_by_plugin.insert(TEAM_PLUGIN_NAME.to_string(), names);
            for t in team_tools {
                new_tools.push((TEAM_PLUGIN_NAME.to_string(), t));
            }
        }

        if next_enabled.contains(SHELL_PLUGIN_NAME) {
            let t = shell_tool();
            tool_names_by_plugin.insert(SHELL_PLUGIN_NAME.to_string(), vec![t.name.clone()]);
            new_tools.push((SHELL_PLUGIN_NAME.to_string(), t));
        }

        if next_enabled.contains(WEB_PLUGIN_NAME) {
            let search_endpoint = prefs
                .get(WEB_PLUGIN_NAME)
                .and_then(|p| p.config.as_ref())
                .and_then(|c| c.get("searchEndpoint"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let wt = web_tools(search_endpoint);
            tool_names_by_plugin.insert(
                WEB_PLUGIN_NAME.to_string(),
                wt.iter().map(|t| t.name.clone()).collect(),
            );
            for t in wt {
                new_tools.push((WEB_PLUGIN_NAME.to_string(), t));
            }
        }

        if next_enabled.contains(MCP_PLUGIN_NAME) {
            let servers: Vec<McpServerConfig> = prefs
                .get(MCP_PLUGIN_NAME)
                .and_then(|p| p.config.as_ref())
                .and_then(|c| c.get("servers"))
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            if !servers.is_empty() && (force_reload || self.mcp_clients.lock().await.is_empty()) {
                let mounted = mount_mcp_servers(&servers, &self.secrets).await;
                *self.mcp_clients.lock().await = mounted.clients;
                let names = mounted.tools.iter().map(|t| t.name.clone()).collect();
                tool_names_by_plugin.insert(MCP_PLUGIN_NAME.to_string(), names);
                for t in mounted.tools {
                    new_tools.push((MCP_PLUGIN_NAME.to_string(), t));
                }
            } else {
                // Keep existing MCP tools when not force-reloading
                let existing = self.mounted_tools.lock().await;
                let existing_mcp: Vec<ToolDefinition> = existing
                    .iter()
                    .filter(|(p, _)| p == MCP_PLUGIN_NAME)
                    .map(|(_, t)| t.clone())
                    .collect();
                if !existing_mcp.is_empty() {
                    tool_names_by_plugin.insert(
                        MCP_PLUGIN_NAME.to_string(),
                        existing_mcp.iter().map(|t| t.name.clone()).collect(),
                    );
                    for t in existing_mcp {
                        new_tools.push((MCP_PLUGIN_NAME.to_string(), t));
                    }
                }
            }
        }

        if next_enabled.contains(SCHEDULES_PLUGIN_NAME)
            && (force_reload || self.schedules_rt.lock().await.is_none())
        {
            let tasks = parse_schedule_tasks(
                prefs
                    .get(SCHEDULES_PLUGIN_NAME)
                    .and_then(|p| p.config.as_ref())
                    .and_then(|c| c.get("tasks")),
            );
            if let Some(runner) = self.schedule_runner.lock().await.clone() {
                *self.schedules_rt.lock().await = Some(SchedulesRuntime::start(tasks, runner));
            }
        }

        if next_enabled.contains(DISCORD_PLUGIN_NAME) {
            self.discord.set_registered(true).await;
        }

        *self.mounted_tools.lock().await = new_tools;
        *self.enabled_builtins.lock().await = next_enabled.clone();
        self.sync_channels(&current).await;

        let mut summaries = Vec::new();
        for spec in BUILTINS {
            let enabled = next_enabled.contains(spec.name);
            summaries.push(PluginSummary {
                name: spec.name.to_string(),
                key: spec.name.to_string(),
                path: None,
                version: Some(spec.version.to_string()),
                description: Some(spec.description.to_string()),
                origin: "builtin".to_string(),
                enabled,
                approved: true,
                modified: false,
                requires_approval: false,
                state: if enabled { "active" } else { "disabled" }.to_string(),
                tools: tool_names_by_plugin
                    .get(spec.name)
                    .cloned()
                    .unwrap_or_default(),
                error: None,
            });
        }

        for item in discovered {
            if Self::is_builtin_name(&item.name) {
                continue;
            }
            let key = plugin_preference_key(&item);
            let pref = prefs.get(&key);
            let enabled = pref.map(|p| p.enabled).unwrap_or(false);
            let approval = plugin_approval_state(&item, pref);
            let approved = matches!(
                approval,
                PluginApprovalState::NotRequired | PluginApprovalState::Approved
            );
            let error = item.manifest_error.clone().or_else(|| {
                if enabled && approved {
                    Some("JavaScript ESM plugins require Node.js; use plugin-mcp for external tools.".to_string())
                } else {
                    None
                }
            });
            summaries.push(PluginSummary {
                name: item.name,
                key,
                path: item.entry_path,
                version: item.version,
                description: item.description,
                origin: item.origin.as_str().to_string(),
                enabled,
                approved,
                modified: approval == PluginApprovalState::Modified,
                requires_approval: item.requires_approval,
                state: if error.is_some() && enabled {
                    "error"
                } else {
                    "disabled"
                }
                .to_string(),
                tools: Vec::new(),
                error,
            });
        }

        (summaries, self.plugins_dir())
    }

    pub async fn dispose_all(&self) {
        if let Some(rt) = self.schedules_rt.lock().await.take() {
            rt.stop();
        }
        self.discord.stop().await;
        let mut clients = self.mcp_clients.lock().await;
        for c in clients.drain(..) {
            c.close().await;
        }
    }

    fn build_team_tools(&self) -> Vec<ToolDefinition> {
        let team = self.team.clone();
        let bots = self.bots.clone();

        let delegate_work = ToolDefinition {
            name: "delegate_work".to_string(),
            description: "Hand a focused sub-task to another specialist Bot on your team and receive its result. Name the specialist by `botId`, state the exact goal and any files to inspect, and avoid delegating trivial one-step lookups you can do yourself.".to_string(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "botId": { "type": "string", "description": "The target specialist bot id (from your teammates list)." },
                    "task": { "type": "string", "description": "Clear, scoped task for the specialist to complete." },
                    "context": { "type": "string", "description": "Optional concise background or file paths the specialist needs." }
                },
                "required": ["botId", "task"]
            }),
            requires_workspace: false,
            needs_approval: None,
            execute: Arc::new(move |args, ctx| {
                let team = team.clone();
                Box::pin(async move {
                    let from_bot_id = ctx.bot_id.clone().unwrap_or_else(|| DEFAULT_BOT_ID.to_string());
                    let to_bot_id = args.get("botId").and_then(|v| v.as_str()).map(str::trim).unwrap_or("").to_string();
                    let task = args.get("task").and_then(|v| v.as_str()).map(str::trim).unwrap_or("").to_string();
                    let extra = args.get("context").and_then(|v| v.as_str()).map(str::to_string);
                    if to_bot_id.is_empty() || task.is_empty() {
                        return ToolOutcome::failed("delegate_work needs both botId and task.");
                    }
                    if ctx.session_id.is_empty() {
                        return ToolOutcome::failed("Delegation requires an active conversation session.");
                    }
                    let res = team
                        .delegate_work(DelegationInput {
                            from_bot_id,
                            to_bot_id,
                            task,
                            context: extra,
                            parent_session_id: ctx.session_id.clone(),
                            parent_call_id: format!("del_{}", uuid::Uuid::new_v4()),
                            space_id: ctx.space_id.clone(),
                            cancel: ctx.cancel.clone(),
                        })
                        .await;
                    if res.ok {
                        ToolOutcome::ok(res.reply)
                    } else {
                        ToolOutcome::failed(res.reply)
                    }
                })
            }),
        };

        let team_note = self.team.clone();
        let bots_note = bots.clone();
        let note_bot = ToolDefinition {
            name: "note_bot".to_string(),
            description: "Leave a short, silent note for another Bot without starting a turn immediately. The note will appear in that Bot’s instructions the next time it runs.".to_string(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "botId": { "type": "string", "description": "The recipient bot id." },
                    "note": { "type": "string", "description": "One concise note for your teammate." }
                },
                "required": ["botId", "note"]
            }),
            requires_workspace: false,
            needs_approval: None,
            execute: Arc::new(move |args, ctx| {
                let team = team_note.clone();
                let bots = bots_note.clone();
                Box::pin(async move {
                    let from_bot_id = ctx.bot_id.clone().unwrap_or_else(|| DEFAULT_BOT_ID.to_string());
                    let to_bot_id = args.get("botId").and_then(|v| v.as_str()).map(str::trim).unwrap_or("").to_string();
                    let note = args.get("note").and_then(|v| v.as_str()).map(str::trim).unwrap_or("").to_string();
                    if to_bot_id.is_empty() || note.is_empty() {
                        return ToolOutcome::failed("note_bot needs both botId and note.");
                    }
                    let Some(recipient) = bots.get(&to_bot_id).await else {
                        return ToolOutcome::failed(format!("There is no bot with id \"{to_bot_id}\"."));
                    };
                    let sender = bots.get(&from_bot_id).await;
                    let from_name = sender.map(|b| b.name).unwrap_or_else(|| from_bot_id.clone());
                    if let Err(err) = team
                        .inbox
                        .leave_note(
                            &to_bot_id,
                            crate::engine::team::BotNote {
                                from_bot_id,
                                from_name,
                                note,
                                at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                            },
                        )
                        .await
                    {
                        return ToolOutcome::failed(format!("Could not leave note for {}: {err}", recipient.name));
                    }
                    ToolOutcome::ok(format!("Left a note for {}.", recipient.name))
                })
            }),
        };

        let bots_propose = bots.clone();
        let propose_bot = ToolDefinition {
            name: "propose_bot".to_string(),
            description: "Main Bot only: propose creating a new specialist Bot for the user. Always pauses for user approval showing the name, role, permissions, and instructions.".to_string(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Display name for the new specialist bot." },
                    "role": { "type": "string", "description": "Short role subtitle, e.g. \"Python Reviewer\"." },
                    "instructions": { "type": "string", "description": "Focused instructions for this specialist." },
                    "permissionPreset": { "type": "string", "enum": ["read-only", "ask-writes", "workspace-auto"] },
                    "color": { "type": "string", "enum": ["moss", "sky", "amber", "rose", "violet", "teal"] }
                },
                "required": ["name", "role", "instructions"]
            }),
            requires_workspace: false,
            needs_approval: Some(Arc::new(|_, _| Box::pin(async { true }))),
            execute: Arc::new(move |args, ctx| {
                let bots = bots_propose.clone();
                Box::pin(async move {
                    let caller = bots.get(ctx.bot_id.as_deref().unwrap_or(DEFAULT_BOT_ID)).await;
                    if !caller.is_some_and(|b| b.is_main) {
                        return ToolOutcome::failed("Only a Main Bot can create new specialist bots.");
                    }
                    let preset = match args.get("permissionPreset").and_then(|v| v.as_str()) {
                        Some("read-only") => PermissionPreset::ReadOnly,
                        Some("workspace-auto") => PermissionPreset::WorkspaceAuto,
                        _ => PermissionPreset::AskWrites,
                    };
                    let color = args
                        .get("color")
                        .and_then(|v| v.as_str())
                        .and_then(|s| serde_json::from_value::<BotAccentColor>(Value::String(s.to_string())).ok());
                    match bots
                        .create(CreateBotInput {
                            id: None,
                            name: args.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            role: args.get("role").and_then(|v| v.as_str()).map(str::to_string),
                            avatar: color.map(|c| crate::store::bots::CreateBotAvatar { glyph: None, color: Some(c) }),
                            instructions: args.get("instructions").and_then(|v| v.as_str()).map(str::to_string),
                            is_main: None,
                            default_space_id: ctx.space_id.clone(),
                            endpoint_id: None,
                            sampling_mode: None,
                            permission_preset: Some(preset),
                            enabled_plugins: Some(vec![TEAM_PLUGIN_NAME.to_string()]),
                            budgets: None,
                        })
                        .await
                    {
                        Ok(created) => ToolOutcome::ok(format!(
                            "Created specialist bot \"{}\" (id: {}, permissions: {:?}).",
                            created.name, created.id, created.permission_preset
                        )),
                        Err(e) => ToolOutcome::failed(e),
                    }
                })
            }),
        };

        let team_room = self.team.clone();
        let bots_room = bots;
        let propose_room = ToolDefinition {
            name: "propose_room".to_string(),
            description: "Main Bot only: propose creating a shared Team Room (group chat) where multiple bots collaborate in the current Space. Always asks the user for approval first.".to_string(),
            parameters_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Name for the Team Room." },
                    "memberBotIds": { "type": "array", "items": { "type": "string" }, "description": "At least two bot ids to include in the room." },
                    "leadBotId": { "type": "string", "description": "Which bot answers by default when no @mention is used." }
                },
                "required": ["name", "memberBotIds"]
            }),
            requires_workspace: false,
            needs_approval: Some(Arc::new(|_, _| Box::pin(async { true }))),
            execute: Arc::new(move |args, ctx| {
                let team = team_room.clone();
                let bots = bots_room.clone();
                Box::pin(async move {
                    let caller = bots.get(ctx.bot_id.as_deref().unwrap_or(DEFAULT_BOT_ID)).await;
                    if !caller.is_some_and(|b| b.is_main) {
                        return ToolOutcome::failed("Only a Main Bot can create Team Rooms.");
                    }
                    let members: Vec<String> = args
                        .get("memberBotIds")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                        .unwrap_or_default();
                    match team
                        .create_room(CreateRoomInput {
                            name: args.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            space_id: ctx.space_id.clone(),
                            member_bot_ids: members,
                            lead_bot_id: args.get("leadBotId").and_then(|v| v.as_str()).map(str::to_string),
                        })
                        .await
                    {
                        Ok(room) => ToolOutcome::ok(format!(
                            "Created Team Room \"{}\" (session: {}) with {}.",
                            room.title,
                            room.session_id,
                            room.member_bot_ids.join(", ")
                        )),
                        Err(e) => ToolOutcome::failed(e),
                    }
                })
            }),
        };

        vec![
            delegate_work,
            note_bot,
            propose_bot,
            propose_room,
            propose_skill_tool(),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::sessions::FileSessionStore;

    #[tokio::test]
    async fn hides_propose_tools_from_non_main_bots_and_peeks_inbox() {
        let root = std::env::temp_dir().join(format!("moss_plugins_mod_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let settings = Arc::new(SettingsStore::new(root.clone()));
        let bots = Arc::new(BotStore::new(root.join("bots")));
        let main_bot = bots.ensure_default().await;
        assert!(main_bot.is_main);
        let worker = bots
            .create(CreateBotInput {
                id: Some("worker".to_string()),
                name: "Worker".to_string(),
                role: Some("Helper".to_string()),
                avatar: None,
                instructions: Some("Help".to_string()),
                is_main: Some(false),
                default_space_id: None,
                endpoint_id: None,
                sampling_mode: None,
                permission_preset: Some(PermissionPreset::AskWrites),
                enabled_plugins: Some(vec![TEAM_PLUGIN_NAME.to_string()]),
                budgets: None,
            })
            .await
            .unwrap();
        let team = Arc::new(TeamOrchestrator::new(
            Arc::new(FileSessionStore::new(root.join("sessions"))),
            bots.clone(),
            root.join("rooms"),
            root.join("bots"),
            Arc::new(|_| {}),
        ));
        let host = PluginHost::new(
            root.join("plugins"),
            settings,
            bots,
            team.clone(),
            Arc::new(SecretVault::new()),
        );
        host.reconcile(false).await;

        let main_tools = host
            .registered_tools_for_bot(Some(&main_bot.id), None)
            .await;
        assert!(main_tools.iter().any(|t| t.name == "propose_bot"));
        assert!(main_tools.iter().any(|t| t.name == "propose_room"));

        let worker_tools = host
            .registered_tools_for_bot(Some(&worker.id), None)
            .await;
        assert!(!worker_tools.iter().any(|t| t.name == "propose_bot"));
        assert!(!worker_tools.iter().any(|t| t.name == "propose_room"));

        team.inbox
            .leave_note(
                &worker.id,
                crate::engine::team::BotNote {
                    from_bot_id: main_bot.id.clone(),
                    from_name: main_bot.name.clone(),
                    note: "check tests".to_string(),
                    at: "2026-12-25T00:00:00.000Z".to_string(),
                },
            )
            .await
            .unwrap();
        let sections = host.prompt_sections(Some(&worker.id), None).await;
        assert!(sections.join("\n").contains("check tests"));
        // Note must still exist in inbox until the turn succeeds and drains it.
        assert_eq!(team.inbox.peek(&worker.id).await.len(), 1);

        let _ = std::fs::remove_dir_all(&root);
    }
}
