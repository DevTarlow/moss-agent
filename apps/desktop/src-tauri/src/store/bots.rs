use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;
use tokio::fs;

use crate::protocol::{
    BotAccentColor, BotAvatar, BotProfile, BotTemplate, BudgetSettings, PermissionPreset,
};
use crate::store::memory::MemoryStore;

pub const DEFAULT_BOT_ID: &str = "moss";
pub const MAX_BOT_INSTRUCTIONS_CHARS: usize = 4000;

const ACCENT_COLORS: [BotAccentColor; 6] = [
    BotAccentColor::Moss,
    BotAccentColor::Sky,
    BotAccentColor::Amber,
    BotAccentColor::Rose,
    BotAccentColor::Violet,
    BotAccentColor::Teal,
];

pub fn is_bot_id(candidate: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9_-]{0,47}$").unwrap());
    re.is_match(candidate)
}

pub fn default_moss_bot() -> BotProfile {
    BotProfile {
        id: DEFAULT_BOT_ID.to_string(),
        name: "Moss".to_string(),
        role: "Generalist & Coordinator".to_string(),
        avatar: BotAvatar {
            glyph: "M".to_string(),
            color: BotAccentColor::Moss,
        },
        instructions: "You are the main desktop assistant and coordinator. Handle everyday tasks directly, or delegate specialised sub-tasks to specialist bots when the team plugin is active.".to_string(),
        is_main: true,
        default_space_id: None,
        endpoint_id: None,
        sampling_mode: None,
        permission_preset: PermissionPreset::AskWrites,
        enabled_plugins: vec!["plugin-team".to_string()],
        budgets: None,
        archived: None,
    }
}

pub fn bot_templates() -> Vec<BotTemplate> {
    vec![
        BotTemplate {
            id: "coder".to_string(),
            name: "Ada".to_string(),
            role: "Code & Refactoring".to_string(),
            avatar: BotAvatar {
                glyph: "A".to_string(),
                color: BotAccentColor::Sky,
            },
            instructions: "Focus on clean, idiomatic code changes with minimal diffs. Read surrounding code before editing, prefer edit_file for targeted edits, and call out edge cases and verification steps clearly.".to_string(),
            sampling_mode: Some("thinking".to_string()),
            permission_preset: PermissionPreset::AskWrites,
            enabled_plugins: vec!["plugin-team".to_string()],
        },
        BotTemplate {
            id: "reviewer".to_string(),
            name: "Scout".to_string(),
            role: "Code & Design Review".to_string(),
            avatar: BotAvatar {
                glyph: "S".to_string(),
                color: BotAccentColor::Amber,
            },
            instructions: "Inspect code read-only to find correctness bugs, edge cases, security holes, and unnecessary complexity. Cite exact file paths and line numbers, and rank findings from highest risk to lowest.".to_string(),
            sampling_mode: Some("thinking".to_string()),
            permission_preset: PermissionPreset::ReadOnly,
            enabled_plugins: vec!["plugin-team".to_string()],
        },
        BotTemplate {
            id: "researcher".to_string(),
            name: "Sage".to_string(),
            role: "Reading & Synthesis".to_string(),
            avatar: BotAvatar {
                glyph: "R".to_string(),
                color: BotAccentColor::Teal,
            },
            instructions: "Explore documentation, codebases, and notes to answer questions with evidence. Always quote or cite exact sources and clearly separate verified facts from hypotheses.".to_string(),
            sampling_mode: Some("thinking".to_string()),
            permission_preset: PermissionPreset::ReadOnly,
            enabled_plugins: vec!["plugin-team".to_string()],
        },
        BotTemplate {
            id: "writer".to_string(),
            name: "Quill".to_string(),
            role: "Docs & Clear Prose".to_string(),
            avatar: BotAvatar {
                glyph: "Q".to_string(),
                color: BotAccentColor::Violet,
            },
            instructions: "Draft clear, direct documentation, READMEs, release notes, and explanations in plain language. Avoid filler and buzzwords; prefer concrete examples and concise structure.".to_string(),
            sampling_mode: Some("creative".to_string()),
            permission_preset: PermissionPreset::AskWrites,
            enabled_plugins: vec!["plugin-team".to_string()],
        },
    ]
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotAvatar {
    pub glyph: Option<String>,
    pub color: Option<BotAccentColor>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotInput {
    pub id: Option<String>,
    pub name: String,
    pub role: Option<String>,
    pub avatar: Option<CreateBotAvatar>,
    pub instructions: Option<String>,
    pub is_main: Option<bool>,
    pub default_space_id: Option<String>,
    pub endpoint_id: Option<String>,
    pub sampling_mode: Option<String>,
    pub permission_preset: Option<PermissionPreset>,
    pub enabled_plugins: Option<Vec<String>>,
    pub budgets: Option<BudgetSettings>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotPatch {
    pub name: Option<String>,
    pub role: Option<String>,
    pub avatar: Option<CreateBotAvatar>,
    pub instructions: Option<String>,
    pub is_main: Option<bool>,
    pub default_space_id: Option<String>,
    pub endpoint_id: Option<String>,
    pub sampling_mode: Option<String>,
    pub permission_preset: Option<PermissionPreset>,
    pub enabled_plugins: Option<Vec<String>>,
    pub budgets: Option<BudgetSettings>,
    pub archived: Option<bool>,
}

pub struct BotStore {
    root: PathBuf,
}

impl BotStore {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn profile_path(&self, bot_id: &str) -> Result<PathBuf, String> {
        if !is_bot_id(bot_id) {
            return Err(format!("\"{bot_id}\" is not a valid bot id."));
        }
        Ok(self.root.join(format!("{bot_id}.json")))
    }

    pub fn memory_store_for(&self, bot_id: &str) -> Result<MemoryStore, String> {
        if !is_bot_id(bot_id) {
            return Err(format!("\"{bot_id}\" is not a valid bot id."));
        }
        Ok(MemoryStore::new(self.root.join(bot_id)))
    }

    pub async fn ensure_default(&self) -> BotProfile {
        if let Some(existing) = self.get(DEFAULT_BOT_ID).await {
            return existing;
        }
        let def = default_moss_bot();
        let _ = self.write_profile(&def).await;
        def
    }

    pub async fn resolve_bot(&self, bot_id: Option<&str>) -> BotProfile {
        self.ensure_default().await;
        if let Some(id) = bot_id.filter(|s| !s.is_empty()) {
            if let Some(found) = self.get(id).await {
                return found;
            }
        }
        self.get(DEFAULT_BOT_ID).await.unwrap_or_else(default_moss_bot)
    }

    pub async fn list(&self) -> Vec<BotProfile> {
        self.ensure_default().await;
        let Ok(mut entries) = fs::read_dir(&self.root).await else {
            return vec![default_moss_bot()];
        };
        let mut bots = Vec::new();
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name();
            let Some(s) = name.to_str() else { continue };
            let Some(id) = s.strip_suffix(".json") else { continue };
            if !is_bot_id(id) {
                continue;
            }
            if let Some(profile) = self.get(id).await {
                bots.push(profile);
            }
        }
        bots.sort_by(|a, b| {
            if a.id == DEFAULT_BOT_ID {
                return std::cmp::Ordering::Less;
            }
            if b.id == DEFAULT_BOT_ID {
                return std::cmp::Ordering::Greater;
            }
            if a.is_main != b.is_main {
                return b.is_main.cmp(&a.is_main);
            }
            a.name.cmp(&b.name)
        });
        bots
    }

    pub async fn get(&self, bot_id: &str) -> Option<BotProfile> {
        let path = self.profile_path(bot_id).ok()?;
        let raw = fs::read_to_string(path).await.ok()?;
        let parsed: BotProfile = serde_json::from_str(&raw).ok()?;
        if !is_bot_id(&parsed.id) || parsed.name.trim().is_empty() {
            return None;
        }
        Some(parsed)
    }

    pub async fn create(&self, input: CreateBotInput) -> Result<BotProfile, String> {
        let existing = self.list().await;
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err("A bot needs a name.".to_string());
        }
        let id = match input.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => s.to_lowercase(),
            None => slug_bot_id(&name, &existing),
        };
        if !is_bot_id(&id) {
            return Err(format!(
                "\"{id}\" is not a valid bot id (use lowercase letters, numbers, - or _)."
            ));
        }
        if existing.iter().any(|b| b.id == id) {
            return Err(format!("A bot with id \"{id}\" already exists."));
        }

        let glyph: String = input
            .avatar
            .as_ref()
            .and_then(|a| a.glyph.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                name.chars()
                    .next()
                    .map(|c| c.to_uppercase().to_string())
                    .unwrap_or_else(|| "B".to_string())
            })
            .chars()
            .take(2)
            .collect();
        let color = input
            .avatar
            .as_ref()
            .and_then(|a| a.color)
            .unwrap_or_else(|| ACCENT_COLORS[existing.len() % ACCENT_COLORS.len()]);

        let plugins = dedup_plugins(
            input
                .enabled_plugins
                .unwrap_or_else(|| vec!["plugin-team".to_string()]),
        );

        let profile = BotProfile {
            id,
            name: name.chars().take(48).collect(),
            role: input.role.unwrap_or_default().trim().chars().take(80).collect(),
            avatar: BotAvatar { glyph, color },
            instructions: input
                .instructions
                .unwrap_or_default()
                .trim()
                .chars()
                .take(MAX_BOT_INSTRUCTIONS_CHARS)
                .collect(),
            is_main: input.is_main.unwrap_or(false),
            default_space_id: non_empty_opt(input.default_space_id),
            endpoint_id: non_empty_opt(input.endpoint_id),
            sampling_mode: non_empty_opt(input.sampling_mode),
            permission_preset: input.permission_preset.unwrap_or(PermissionPreset::AskWrites),
            enabled_plugins: plugins,
            budgets: input.budgets,
            archived: None,
        };
        self.write_profile(&profile).await?;
        Ok(profile)
    }

    pub async fn update(&self, bot_id: &str, patch: UpdateBotPatch) -> Result<BotProfile, String> {
        let current = match self.get(bot_id).await {
            Some(b) => b,
            None if bot_id == DEFAULT_BOT_ID => self.ensure_default().await,
            None => return Err(format!("There is no bot called \"{bot_id}\".")),
        };

        let name: String = match patch.name {
            None => current.name.clone(),
            Some(n) => {
                let t: String = n.trim().chars().take(48).collect();
                if t.is_empty() {
                    return Err("A bot needs a name.".to_string());
                }
                t
            }
        };

        let opt_str = |next: Option<String>, prev: Option<String>| -> Option<String> {
            match next {
                None => prev,
                Some(s) => {
                    let t = s.trim().to_string();
                    if t.is_empty() { None } else { Some(t) }
                }
            }
        };

        let glyph: String = patch
            .avatar
            .as_ref()
            .and_then(|a| a.glyph.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&current.avatar.glyph)
            .chars()
            .take(2)
            .collect();
        let color = patch
            .avatar
            .as_ref()
            .and_then(|a| a.color)
            .unwrap_or(current.avatar.color);

        let updated = BotProfile {
            id: current.id,
            name,
            role: match patch.role {
                None => current.role,
                Some(r) => r.trim().chars().take(80).collect(),
            },
            avatar: BotAvatar { glyph, color },
            instructions: match patch.instructions {
                None => current.instructions,
                Some(i) => i.trim().chars().take(MAX_BOT_INSTRUCTIONS_CHARS).collect(),
            },
            is_main: patch.is_main.unwrap_or(current.is_main),
            default_space_id: opt_str(patch.default_space_id, current.default_space_id),
            endpoint_id: opt_str(patch.endpoint_id, current.endpoint_id),
            sampling_mode: opt_str(patch.sampling_mode, current.sampling_mode),
            permission_preset: patch.permission_preset.unwrap_or(current.permission_preset),
            enabled_plugins: match patch.enabled_plugins {
                None => current.enabled_plugins,
                Some(p) => dedup_plugins(p),
            },
            budgets: patch.budgets.or(current.budgets),
            archived: patch.archived.or(current.archived),
        };
        self.write_profile(&updated).await?;
        Ok(updated)
    }

    pub async fn remove(&self, bot_id: &str) -> Result<(), String> {
        if bot_id == DEFAULT_BOT_ID {
            return Err("The default Moss bot cannot be deleted.".to_string());
        }
        let path = self.profile_path(bot_id)?;
        match fs::remove_file(path).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        let _ = fs::remove_dir_all(self.root.join(bot_id)).await;
        Ok(())
    }

    async fn write_profile(&self, profile: &BotProfile) -> Result<(), String> {
        fs::create_dir_all(&self.root)
            .await
            .map_err(|e| e.to_string())?;
        let path = self.profile_path(&profile.id)?;
        let json = serde_json::to_string_pretty(profile).map_err(|e| e.to_string())?;
        fs::write(path, format!("{json}\n"))
            .await
            .map_err(|e| e.to_string())
    }
}

fn non_empty_opt(s: Option<String>) -> Option<String> {
    s.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn dedup_plugins(list: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in list {
        if !item.is_empty() && seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

fn slug_bot_id(name: &str, existing: &[BotProfile]) -> String {
    let raw: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let collapsed = raw
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let base: String = collapsed.chars().take(24).collect();
    let base = if base.is_empty() { "bot".to_string() } else { base };
    if !existing.iter().any(|b| b.id == base) {
        return base;
    }
    for i in 2..100 {
        let candidate = format!("{base}-{i}");
        if !existing.iter().any(|b| b.id == candidate) {
            return candidate;
        }
    }
    format!("{base}-{}", &uuid::Uuid::new_v4().to_string()[..6])
}
