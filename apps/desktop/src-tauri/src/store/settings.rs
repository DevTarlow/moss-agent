use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::fs;
use tokio::sync::Mutex;

use crate::protocol::{
    BudgetSettings, ChannelBinding, EndpointConfig, PaneSettings, PluginPreference, Settings,
    SpaceSettings, ThemeMode,
};
use crate::plugins::loader::{discover_plugins_in, PluginOrigin};
use crate::plugins::PluginHost;
use crate::store::endpoint::{normalise_endpoint, DEFAULT_MODEL_URL};
use crate::tools::paths::atomic_write;

pub const SETTINGS_VERSION: u32 = 4;

pub const BUDGET_MIN_STEPS: u64 = 1;
pub const BUDGET_MAX_STEPS: u64 = 40;
pub const BUDGET_MIN_TOOL_CALLS: u64 = 0;
pub const BUDGET_MAX_TOOL_CALLS: u64 = 64;
pub const BUDGET_MIN_TIMEOUT_MS: u64 = 30_000;
pub const BUDGET_MAX_TIMEOUT_MS: u64 = 30 * 60_000;

pub fn default_settings() -> Settings {
    Settings {
        version: SETTINGS_VERSION,
        model_url: DEFAULT_MODEL_URL.to_string(),
        spaces: Vec::new(),
        active_space_id: None,
        sampling_mode: None,
        budgets: None,
        plugins: None,
        endpoints: None,
        default_endpoint_id: None,
        channels: None,
        theme: None,
        panes: None,
    }
}

pub fn space_id_for(path: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest[..12].to_string()
}

pub fn endpoint_in(document: &Settings, endpoint_id: Option<&str>) -> EndpointConfig {
    let list = document.endpoints.as_deref().unwrap_or(&[]);
    if let Some(id) = endpoint_id.filter(|s| !s.is_empty()) {
        if let Some(exact) = list.iter().find(|ep| ep.id == id) {
            return exact.clone();
        }
    }
    let def = match document.default_endpoint_id.as_deref() {
        None => list.first(),
        Some(def_id) => list.iter().find(|ep| ep.id == def_id).or_else(|| list.first()),
    };
    if let Some(ep) = def {
        return ep.clone();
    }
    EndpointConfig {
        id: "default".to_string(),
        name: "Local Server".to_string(),
        url: document.model_url.clone(),
        model: None,
        auth_ref: None,
        max_concurrent: Some(1),
        sampling_mode: None,
    }
}

pub fn workspace_in(document: &Settings, space_id: Option<&str>) -> Option<String> {
    if let Some(sid) = space_id {
        return document
            .spaces
            .iter()
            .find(|s| s.id == sid)
            .map(|s| s.path.clone());
    }
    let selected = document
        .active_space_id
        .as_deref()
        .or_else(|| document.spaces.first().map(|s| s.id.as_str()));
    selected.and_then(|sid| {
        document
            .spaces
            .iter()
            .find(|s| s.id == sid)
            .map(|s| s.path.clone())
    })
}

pub fn theme_from_value(val: &Value) -> Option<ThemeMode> {
    match val.as_str()? {
        "system" => Some(ThemeMode::System),
        "light" => Some(ThemeMode::Light),
        "dark" => Some(ThemeMode::Dark),
        _ => None,
    }
}

fn pane_width_from(val: Option<&Value>) -> Option<i64> {
    let n = val?.as_f64()?;
    if n.is_finite() && n > 0.0 {
        Some(n.round() as i64)
    } else {
        None
    }
}

pub fn panes_from_value(val: &Value) -> Option<PaneSettings> {
    let obj = val.as_object()?;
    let rail_width = pane_width_from(obj.get("railWidth"));
    let inspector_width = pane_width_from(obj.get("inspectorWidth"));
    let rail_collapsed = obj.get("railCollapsed").and_then(|v| v.as_bool());
    let inspector_collapsed = obj.get("inspectorCollapsed").and_then(|v| v.as_bool());
    if rail_width.is_none()
        && inspector_width.is_none()
        && rail_collapsed.is_none()
        && inspector_collapsed.is_none()
    {
        return None;
    }
    Some(PaneSettings {
        rail_width,
        inspector_width,
        rail_collapsed,
        inspector_collapsed,
    })
}

fn name_for(path: &str, kept: &[SpaceSettings]) -> String {
    let p = Path::new(path);
    let base = p
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string();
    if !kept.iter().any(|s| s.name == base) {
        return base;
    }
    let parent = p
        .parent()
        .and_then(|par| par.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let qualified = if parent.is_empty() {
        base
    } else {
        format!("{parent}/{base}")
    };
    if !kept.iter().any(|s| s.name == qualified) {
        return qualified;
    }
    format!("{qualified} ({})", &space_id_for(path)[..4])
}

fn spaces_from_values(value: Option<&Value>, legacy_root: Option<&Value>) -> Vec<SpaceSettings> {
    let mut kept = Vec::new();
    if let Some(arr) = value.and_then(|v| v.as_array()) {
        for entry in arr {
            let Some(obj) = entry.as_object() else { continue };
            let path = obj
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if path.is_empty() {
                continue;
            }
            let id = space_id_for(path);
            if kept.iter().any(|s: &SpaceSettings| s.id == id) {
                continue;
            }
            let name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| name_for(path, &kept));
            kept.push(SpaceSettings {
                id,
                name,
                path: path.to_string(),
            });
        }
    }
    if kept.is_empty() {
        if let Some(legacy) = legacy_root.and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            kept.push(SpaceSettings {
                id: space_id_for(legacy),
                name: name_for(legacy, &kept),
                path: legacy.to_string(),
            });
        }
    }
    kept
}

fn active_in(spaces: &[SpaceSettings], candidate: Option<&str>) -> Option<String> {
    let c = candidate.filter(|s| !s.is_empty())?;
    if spaces.iter().any(|s| s.id == c) {
        Some(c.to_string())
    } else {
        None
    }
}

fn budgets_from_value(value: Option<&Value>) -> Option<BudgetSettings> {
    let obj = value?.as_object()?;
    let max_steps = obj
        .get("maxSteps")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| n.round() as u64)
        .filter(|v| {
            let ok = (BUDGET_MIN_STEPS..=BUDGET_MAX_STEPS).contains(v);
            if !ok {
                eprintln!("[settings] Ignoring out-of-bounds maxSteps={v} in settings.json");
            }
            ok
        });
    let max_tool_calls = obj
        .get("maxToolCalls")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| n.round() as u64)
        .filter(|v| {
            let ok = (BUDGET_MIN_TOOL_CALLS..=BUDGET_MAX_TOOL_CALLS).contains(v);
            if !ok {
                eprintln!("[settings] Ignoring out-of-bounds maxToolCalls={v} in settings.json");
            }
            ok
        });
    let timeout_ms = obj
        .get("timeoutMs")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| n.round() as u64)
        .filter(|v| {
            let ok = (BUDGET_MIN_TIMEOUT_MS..=BUDGET_MAX_TIMEOUT_MS).contains(v);
            if !ok {
                eprintln!("[settings] Ignoring out-of-bounds timeoutMs={v} in settings.json");
            }
            ok
        });
    if max_steps.is_none() && max_tool_calls.is_none() && timeout_ms.is_none() {
        None
    } else {
        Some(BudgetSettings {
            max_steps,
            max_tool_calls,
            timeout_ms,
        })
    }
}

fn merged_budgets(
    current: Option<&BudgetSettings>,
    patch: Option<&BudgetSettings>,
) -> Result<Option<BudgetSettings>, String> {
    let Some(p) = patch else {
        return Ok(current.cloned());
    };
    let mut merged = current.cloned().unwrap_or_default();
    if let Some(v) = p.max_steps {
        if !(BUDGET_MIN_STEPS..=BUDGET_MAX_STEPS).contains(&v) {
            return Err(format!(
                "maxSteps must be between {BUDGET_MIN_STEPS} and {BUDGET_MAX_STEPS}."
            ));
        }
        merged.max_steps = Some(v);
    }
    if let Some(v) = p.max_tool_calls {
        if !(BUDGET_MIN_TOOL_CALLS..=BUDGET_MAX_TOOL_CALLS).contains(&v) {
            return Err(format!(
                "maxToolCalls must be between {BUDGET_MIN_TOOL_CALLS} and {BUDGET_MAX_TOOL_CALLS}."
            ));
        }
        merged.max_tool_calls = Some(v);
    }
    if let Some(v) = p.timeout_ms {
        if !(BUDGET_MIN_TIMEOUT_MS..=BUDGET_MAX_TIMEOUT_MS).contains(&v) {
            return Err(format!(
                "timeoutMs must be between {BUDGET_MIN_TIMEOUT_MS} and {BUDGET_MAX_TIMEOUT_MS}."
            ));
        }
        merged.timeout_ms = Some(v);
    }
    if merged.max_steps.is_none() && merged.max_tool_calls.is_none() && merged.timeout_ms.is_none() {
        Ok(None)
    } else {
        Ok(Some(merged))
    }
}

fn plugins_from_value(value: Option<&Value>) -> Option<HashMap<String, PluginPreference>> {
    let obj = value?.as_object()?;
    let mut out = HashMap::new();
    for (name, entry) in obj {
        let Some(rec) = entry.as_object() else { continue };
        let Some(enabled) = rec.get("enabled").and_then(|v| v.as_bool()) else {
            continue;
        };
        let approved = rec.get("approved").and_then(|v| v.as_bool());
        let fingerprint = rec
            .get("fingerprint")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());
        let config = rec.get("config").and_then(|v| v.as_object()).map(|m| {
            m.iter().map(|(k, v)| (k.clone(), v.clone())).collect::<HashMap<_, _>>()
        });
        out.insert(
            name.clone(),
            PluginPreference {
                enabled,
                approved,
                fingerprint,
                config,
            },
        );
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Legacy builds keyed discovered plugins by manifest name; current builds key them by the
/// absolute entry path so two plugins with the same name in different Spaces stay separate.
///
/// A legacy name that matches exactly one discovered entry path is moved onto that key,
/// keeping its enabled flag, approval, fingerprint and config. If the entry-path key is
/// already present, the newer key wins and the legacy duplicate is dropped. A legacy name
/// matching two or more discovered plugins is ambiguous: it is dropped rather than enabling
/// or approving both, which resets those plugins to their defaults. An unmatched legacy
/// slug is dropped for the same reason. Built-in plugin names and entry-path-shaped keys
/// are preserved as they are.
async fn remap_legacy_plugin_preferences(
    root: &Path,
    spaces: &[SpaceSettings],
    raw: Option<HashMap<String, PluginPreference>>,
) -> Option<HashMap<String, PluginPreference>> {
    let mut prefs = raw?;
    let mut discovered: Vec<(String, String)> = Vec::new();
    let mut dirs = vec![root.join("plugins")];
    for space in spaces {
        dirs.push(
            PathBuf::from(&space.path)
                .join(".agents")
                .join("plugins"),
        );
    }
    for dir in dirs {
        for item in discover_plugins_in(&dir, PluginOrigin::User).await {
            if let Some(entry_path) = item.entry_path {
                discovered.push((item.name, entry_path));
            }
        }
    }
    let known_paths: HashSet<String> = discovered
        .iter()
        .map(|(_, entry_path)| entry_path.clone())
        .collect();
    let mut out: HashMap<String, PluginPreference> = HashMap::new();
    let mut legacy: Vec<(String, PluginPreference)> = Vec::new();
    for (key, pref) in prefs.drain() {
        if known_paths.contains(&key) || PluginHost::is_builtin_name(&key) {
            out.insert(key, pref);
        } else {
            legacy.push((key, pref));
        }
    }
    for (name, pref) in legacy {
        let mut matches: Vec<String> = discovered
            .iter()
            .filter(|(plugin_name, _)| plugin_name == &name)
            .map(|(_, entry_path)| entry_path.clone())
            .collect();
        matches.sort();
        matches.dedup();
        if matches.len() == 1 {
            let target = matches.remove(0);
            out.entry(target).or_insert(pref);
        } else if name.contains('/') || name.contains('\\') || Path::new(&name).is_absolute() {
            // A preference for a plugin that is not currently on disk: keep it so installing
            // the plugin again restores its approval and config.
            out.insert(name, pref);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn endpoints_from_value(value: Option<&Value>) -> Vec<EndpointConfig> {
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in arr {
        let Some(rec) = item.as_object() else { continue };
        let id = rec.get("id").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        let name = rec.get("name").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        let raw_url = rec.get("url").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        if id.is_empty() || name.is_empty() || raw_url.is_empty() || seen.contains(id) {
            continue;
        }
        let Ok(url) = normalise_endpoint(raw_url) else {
            continue;
        };
        seen.insert(id.to_string());
        let max_concurrent = rec
            .get("maxConcurrent")
            .and_then(|v| v.as_i64())
            .map(|n| n.clamp(1, 8) as usize)
            .unwrap_or(1);
        out.push(EndpointConfig {
            id: id.to_string(),
            name: name.to_string(),
            url,
            model: rec
                .get("model")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            auth_ref: rec
                .get("authRef")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            max_concurrent: Some(max_concurrent),
            sampling_mode: rec
                .get("samplingMode")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        });
    }
    out
}

fn channels_from_value(value: Option<&Value>) -> Option<Vec<ChannelBinding>> {
    let arr = value?.as_array()?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in arr {
        let Some(rec) = item.as_object() else { continue };
        let id = rec.get("id").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        let channel_type = rec.get("channelType").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        let target_kind = match rec.get("targetKind").and_then(|v| v.as_str()) {
            Some("room") => "room",
            Some("bot") => "bot",
            _ => continue,
        };
        let target_id = rec.get("targetId").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        if id.is_empty() || channel_type.is_empty() || target_id.is_empty() || seen.contains(id) {
            continue;
        }
        seen.insert(id.to_string());
        let allowed_sender_ids = rec
            .get("allowedSenderIds")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let allowed_channel_ids = rec
            .get("allowedChannelIds")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());
        out.push(ChannelBinding {
            id: id.to_string(),
            channel_type: channel_type.to_string(),
            target_kind: target_kind.to_string(),
            target_id: target_id.to_string(),
            space_id: rec
                .get("spaceId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            allowed_sender_ids,
            allowed_channel_ids,
        });
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn slug_endpoint_id(name: &str, existing: &[EndpointConfig]) -> String {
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
    let base = if base.is_empty() { "endpoint".to_string() } else { base };
    if !existing.iter().any(|ep| ep.id == base) {
        return base;
    }
    for idx in 2..100 {
        let candidate = format!("{base}-{idx}");
        if !existing.iter().any(|ep| ep.id == candidate) {
            return candidate;
        }
    }
    format!("{base}-{}", &uuid::Uuid::new_v4().to_string()[..6])
}

#[derive(Debug, Default)]
pub struct SettingsPatch {
    pub model_url: Option<String>,
    pub active_space_id: Option<String>,
    pub sampling_mode: Option<String>,
    pub budgets: Option<BudgetSettings>,
    pub plugins: Option<HashMap<String, PluginPreference>>,
    pub channels: Option<Vec<ChannelBinding>>,
    pub theme: Option<ThemeMode>,
    pub panes: Option<PaneSettings>,
}

#[derive(Debug, Default)]
pub struct UpsertEndpointInput {
    pub id: Option<String>,
    pub name: String,
    pub url: String,
    pub model: Option<String>,
    pub auth_ref: Option<String>,
    pub max_concurrent: Option<usize>,
    pub sampling_mode: Option<String>,
}

pub struct SettingsStore {
    root: PathBuf,
    lock: Mutex<()>,
    cached: Mutex<Option<Settings>>,
    corrupt_reason: Mutex<Option<String>>,
}

impl SettingsStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            lock: Mutex::new(()),
            cached: Mutex::new(None),
            corrupt_reason: Mutex::new(None),
        }
    }

    fn path(&self) -> PathBuf {
        self.root.join("settings.json")
    }

    pub async fn load(&self) -> Settings {
        if let Some(c) = self.cached.lock().await.clone() {
            return c;
        }
        let Ok(raw) = fs::read_to_string(self.path()).await else {
            let def = default_settings();
            *self.cached.lock().await = Some(def.clone());
            return def;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            let msg = "settings.json could not be parsed as JSON. Refusing to overwrite it — fix or move the file to save changes.".to_string();
            eprintln!("[settings] {msg}");
            *self.corrupt_reason.lock().await = Some(msg);
            let def = default_settings();
            *self.cached.lock().await = Some(def.clone());
            return def;
        };
        let Some(obj) = parsed.as_object() else {
            let msg = "settings.json is not a JSON object. Refusing to overwrite it — fix or move the file to save changes.".to_string();
            eprintln!("[settings] {msg}");
            *self.corrupt_reason.lock().await = Some(msg);
            let def = default_settings();
            *self.cached.lock().await = Some(def.clone());
            return def;
        };
        let version = obj.get("version").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
        if version > SETTINGS_VERSION {
            let def = default_settings();
            *self.cached.lock().await = Some(def.clone());
            return def;
        }
        let model_url = obj
            .get("modelUrl")
            .and_then(|v| v.as_str())
            .and_then(|s| normalise_endpoint(s).ok())
            .unwrap_or_else(|| DEFAULT_MODEL_URL.to_string());
        let spaces = spaces_from_values(obj.get("spaces"), obj.get("spaceRoot"));
        let active_space_id = active_in(
            &spaces,
            obj.get("activeSpaceId").and_then(|v| v.as_str()),
        );
        let endpoints = endpoints_from_value(obj.get("endpoints"));
        let default_endpoint_id = obj
            .get("defaultEndpointId")
            .and_then(|v| v.as_str())
            .filter(|id| endpoints.iter().any(|ep| ep.id == *id))
            .map(str::to_string)
            .or_else(|| endpoints.first().map(|ep| ep.id.clone()));
        let effective_model_url = default_endpoint_id
            .as_deref()
            .and_then(|id| endpoints.iter().find(|ep| ep.id == id))
            .map(|ep| ep.url.clone())
            .unwrap_or(model_url);
        let plugins = remap_legacy_plugin_preferences(
            &self.root,
            &spaces,
            plugins_from_value(obj.get("plugins")),
        )
        .await;
        let loaded = Settings {
            version: SETTINGS_VERSION,
            model_url: effective_model_url,
            spaces,
            active_space_id,
            sampling_mode: obj
                .get("samplingMode")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            budgets: budgets_from_value(obj.get("budgets")),
            plugins,
            endpoints: if endpoints.is_empty() { None } else { Some(endpoints) },
            default_endpoint_id,
            channels: channels_from_value(obj.get("channels")),
            theme: obj.get("theme").and_then(theme_from_value),
            panes: obj.get("panes").and_then(panes_from_value),
        };
        *self.cached.lock().await = Some(loaded.clone());
        loaded
    }

    pub async fn save(&self, patch: SettingsPatch) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let wanted = match patch.active_space_id {
            None => current.active_space_id.clone(),
            Some(s) if s.trim().is_empty() => None,
            Some(s) => Some(s),
        };
        let active_space_id = active_in(&current.spaces, wanted.as_deref());
        let plugins = match patch.plugins {
            None => current.plugins.clone(),
            Some(new_map) => {
                let mut merged = current.plugins.clone().unwrap_or_default();
                for (k, v) in new_map {
                    merged.insert(k, v);
                }
                if merged.is_empty() { None } else { Some(merged) }
            }
        };
        let next_model_url = match patch.model_url.as_deref() {
            None => current.model_url.clone(),
            Some(u) => normalise_endpoint(u)?,
        };
        let sampling_mode = match patch.sampling_mode {
            None => current.sampling_mode.clone(),
            Some(s) => {
                let t = s.trim().to_string();
                if t.is_empty() { None } else { Some(t) }
            }
        };
        let budgets = merged_budgets(current.budgets.as_ref(), patch.budgets.as_ref())?;
        let theme = patch.theme.or(current.theme);
        let panes = patch.panes.or(current.panes.clone());
        let next_endpoints = if patch.model_url.is_some() {
            current.endpoints.as_ref().map(|eps| {
                let target_id = current
                    .default_endpoint_id
                    .as_deref()
                    .or_else(|| eps.first().map(|e| e.id.as_str()));
                eps.iter()
                    .map(|ep| {
                        if Some(ep.id.as_str()) == target_id {
                            let mut copy = ep.clone();
                            copy.url = next_model_url.clone();
                            copy
                        } else {
                            ep.clone()
                        }
                    })
                    .collect()
            })
        } else {
            current.endpoints.clone()
        };
        let channels = match patch.channels {
            None => current.channels.clone(),
            Some(list) if list.is_empty() => None,
            Some(list) => Some(list),
        };
        let next = Settings {
            version: SETTINGS_VERSION,
            model_url: next_model_url,
            spaces: current.spaces,
            active_space_id,
            sampling_mode,
            budgets,
            plugins,
            endpoints: next_endpoints,
            default_endpoint_id: current.default_endpoint_id,
            channels,
            theme,
            panes,
        };
        self.commit(next).await
    }

    pub async fn upsert_endpoint(&self, input: UpsertEndpointInput) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let url = normalise_endpoint(&input.url)?;
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err("An endpoint needs a name.".to_string());
        }
        let max_concurrent = input.max_concurrent.map(|n| n.clamp(1, 8)).unwrap_or(1);
        let mut list = current.endpoints.clone().unwrap_or_else(|| {
            vec![EndpointConfig {
                id: "default".to_string(),
                name: "Local Server".to_string(),
                url: current.model_url.clone(),
                model: None,
                auth_ref: None,
                max_concurrent: Some(1),
                sampling_mode: None,
            }]
        });
        let id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| slug_endpoint_id(&name, &list));
        let clean = EndpointConfig {
            id: id.clone(),
            name,
            url,
            model: input.model.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
            auth_ref: input.auth_ref.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
            max_concurrent: Some(max_concurrent),
            sampling_mode: input.sampling_mode.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        };
        if let Some(pos) = list.iter().position(|ep| ep.id == id) {
            list[pos] = clean;
        } else {
            list.push(clean);
        }
        let default_endpoint_id = current
            .default_endpoint_id
            .clone()
            .or_else(|| list.first().map(|e| e.id.clone()));
        let default_url = default_endpoint_id
            .as_deref()
            .and_then(|did| list.iter().find(|ep| ep.id == did))
            .map(|ep| ep.url.clone())
            .unwrap_or(current.model_url);
        let next = Settings {
            version: SETTINGS_VERSION,
            model_url: default_url,
            endpoints: Some(list),
            default_endpoint_id,
            ..current
        };
        self.commit(next).await
    }

    pub async fn remove_endpoint(&self, endpoint_id: &str) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let list = current.endpoints.clone().unwrap_or_default();
        let remaining: Vec<EndpointConfig> =
            list.into_iter().filter(|ep| ep.id != endpoint_id).collect();
        let next_default = if current.default_endpoint_id.as_deref() == Some(endpoint_id) {
            remaining.first().map(|ep| ep.id.clone())
        } else {
            current.default_endpoint_id.clone()
        };
        let next_url = next_default
            .as_deref()
            .and_then(|id| remaining.iter().find(|ep| ep.id == id))
            .or_else(|| remaining.first())
            .map(|ep| ep.url.clone())
            .unwrap_or(current.model_url);
        let next = Settings {
            version: SETTINGS_VERSION,
            model_url: next_url,
            endpoints: if remaining.is_empty() { None } else { Some(remaining) },
            default_endpoint_id: next_default,
            ..current
        };
        self.commit(next).await
    }

    pub async fn set_default_endpoint(&self, endpoint_id: &str) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let Some(target) = current
            .endpoints
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .find(|ep| ep.id == endpoint_id)
            .cloned()
        else {
            return Ok(current);
        };
        let next = Settings {
            version: SETTINGS_VERSION,
            model_url: target.url,
            default_endpoint_id: Some(target.id),
            ..current
        };
        self.commit(next).await
    }

    pub async fn add_space(&self, path: &str) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let id = space_id_for(path);
        if current.spaces.iter().any(|s| s.id == id) {
            return Ok(current);
        }
        let mut spaces = current.spaces.clone();
        let name = name_for(path, &spaces);
        spaces.push(SpaceSettings {
            id: id.clone(),
            name,
            path: path.to_string(),
        });
        let next = Settings {
            version: SETTINGS_VERSION,
            spaces,
            active_space_id: Some(id),
            ..current
        };
        self.commit(next).await
    }

    pub async fn remove_space(&self, space_id: &str) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let spaces: Vec<SpaceSettings> = current
            .spaces
            .iter()
            .filter(|s| s.id != space_id)
            .cloned()
            .collect();
        if spaces.len() == current.spaces.len() {
            return Ok(current);
        }
        let candidate = if current.active_space_id.as_deref() == Some(space_id) {
            None
        } else {
            current.active_space_id.as_deref()
        };
        let active_space_id = active_in(&spaces, candidate);
        let next = Settings {
            version: SETTINGS_VERSION,
            spaces,
            active_space_id,
            ..current
        };
        self.commit(next).await
    }

    pub async fn rename_space(&self, space_id: &str, name: &str) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let trimmed = name.trim();
        if trimmed.is_empty() || !current.spaces.iter().any(|s| s.id == space_id) {
            return Ok(current);
        }
        let spaces = current
            .spaces
            .iter()
            .map(|s| {
                if s.id == space_id {
                    SpaceSettings {
                        id: s.id.clone(),
                        name: trimmed.to_string(),
                        path: s.path.clone(),
                    }
                } else {
                    s.clone()
                }
            })
            .collect();
        self.commit(Settings { spaces, ..current }).await
    }

    pub async fn move_space(&self, space_id: &str, to_index: i64) -> Result<Settings, String> {
        let _guard = self.lock.lock().await;
        let current = self.load().await;
        let Some(from) = current.spaces.iter().position(|s| s.id == space_id) else {
            return Ok(current);
        };
        if current.spaces.is_empty() {
            return Ok(current);
        }
        let to = to_index.clamp(0, (current.spaces.len() - 1) as i64) as usize;
        if to == from {
            return Ok(current);
        }
        let mut spaces = current.spaces.clone();
        let moved = spaces.remove(from);
        spaces.insert(to, moved);
        self.commit(Settings { spaces, ..current }).await
    }

    async fn commit(&self, next: Settings) -> Result<Settings, String> {
        if let Some(reason) = self.corrupt_reason.lock().await.as_ref() {
            return Err(reason.clone());
        }
        if let Ok(raw) = fs::read_to_string(self.path()).await {
            match serde_json::from_str::<Value>(&raw) {
                Ok(val) => {
                    if let Some(ver) = val.get("version").and_then(|v| v.as_u64()) {
                        if ver as u32 > SETTINGS_VERSION {
                            return Err(
                                "A newer version of Moss Agent wrote this settings file. This build will not overwrite it."
                                    .to_string(),
                            );
                        }
                    }
                }
                Err(_) => {
                    return Err(
                        "settings.json could not be parsed as JSON. Refusing to overwrite it — fix or move the file to save changes."
                            .to_string(),
                    );
                }
            }
        }
        fs::create_dir_all(&self.root)
            .await
            .map_err(|e| e.to_string())?;
        let json = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        let payload = format!("{json}\n");
        atomic_write(&self.path(), payload.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        *self.cached.lock().await = Some(next.clone());
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn migrates_v1_and_v3_and_refuses_out_of_bounds_budget() {
        let dir = std::env::temp_dir().join(format!("moss_settings_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).await.unwrap();
        fs::write(
            dir.join("settings.json"),
            r#"{"version": 2, "modelUrl": "http://127.0.0.1:8080", "spaceRoot": "/tmp/myproj"}"#,
        )
        .await
        .unwrap();
        let store = SettingsStore::new(dir.clone());
        let loaded = store.load().await;
        assert_eq!(loaded.version, SETTINGS_VERSION);
        assert_eq!(loaded.model_url, "http://127.0.0.1:8080/v1");
        assert_eq!(loaded.spaces.len(), 1);
        assert_eq!(loaded.spaces[0].path, "/tmp/myproj");

        let bad = store
            .save(SettingsPatch {
                budgets: Some(BudgetSettings {
                    max_steps: Some(5000),
                    ..Default::default()
                }),
                ..Default::default()
            })
            .await;
        assert!(bad.is_err());

        let _ = fs::remove_dir_all(&dir).await;
    }

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("moss_settings_{prefix}_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    async fn write_plugin(space: &Path, name: &str) -> String {
        let dir = space.join(".agents").join("plugins").join(name);
        fs::create_dir_all(&dir).await.unwrap();
        fs::write(
            dir.join("moss-plugin.json"),
            format!(r#"{{"name":"{name}","main":"index.mjs"}}"#),
        )
        .await
        .unwrap();
        let entry = dir.join("index.mjs");
        fs::write(&entry, "export default {};\n").await.unwrap();
        entry.to_string_lossy().to_string()
    }

    async fn write_settings(root: &Path, spaces: &[&Path], plugins: Value) {
        let space_entries: Vec<Value> = spaces
            .iter()
            .map(|path| serde_json::json!({"path": path.to_string_lossy()}))
            .collect();
        let doc = serde_json::json!({
            "version": SETTINGS_VERSION,
            "modelUrl": DEFAULT_MODEL_URL,
            "spaces": space_entries,
            "plugins": plugins,
        });
        fs::write(root.join("settings.json"), serde_json::to_string_pretty(&doc).unwrap())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn remaps_a_legacy_plugin_name_to_the_unique_entry_path() {
        let root = temp_dir("remap");
        let space = temp_dir("remap_space");
        let entry = write_plugin(&space, "notes").await;
        write_settings(
            &root,
            &[&space],
            serde_json::json!({
                "notes": {
                    "enabled": true,
                    "approved": true,
                    "fingerprint": "approved-hash",
                    "config": {"searchEndpoint": "https://search.example/q={query}"}
                },
                "plugin-web": {"enabled": true}
            }),
        )
        .await;

        let loaded = SettingsStore::new(root.clone()).load().await;
        let plugins = loaded.plugins.as_ref().expect("plugin preferences");
        let pref = plugins.get(&entry).expect("preference moved to entry path");
        assert!(pref.enabled);
        assert_eq!(pref.approved, Some(true));
        assert_eq!(pref.fingerprint.as_deref(), Some("approved-hash"));
        assert_eq!(
            pref.config
                .as_ref()
                .and_then(|c| c.get("searchEndpoint"))
                .and_then(|v| v.as_str()),
            Some("https://search.example/q={query}")
        );
        assert!(!plugins.contains_key("notes"));
        assert_eq!(plugins.get("plugin-web").map(|p| p.enabled), Some(true));

        use std::sync::Arc;
        use crate::engine::team::TeamOrchestrator;
        use crate::store::bots::BotStore;
        use crate::store::secrets::SecretVault;
        use crate::store::sessions::FileSessionStore;
        let bots = Arc::new(BotStore::new(root.join("bots")));
        let team = Arc::new(TeamOrchestrator::new(
            Arc::new(FileSessionStore::new(root.join("sessions"))),
            bots.clone(),
            root.join("rooms"),
            root.join("bots"),
            Arc::new(|_| {}),
        ));
        let host = PluginHost::new(
            root.join("plugins"),
            Arc::new(SettingsStore::new(root.clone())),
            bots,
            team,
            Arc::new(SecretVault::new()),
        );
        let (summaries, _) = host.reconcile(false).await;
        let notes = summaries
            .iter()
            .find(|plugin| plugin.name == "notes")
            .expect("space plugin listed");
        assert!(notes.enabled, "the remapped preference enables the Space plugin");
        assert_eq!(notes.key, entry);

        let _ = fs::remove_dir_all(&root).await;
        let _ = fs::remove_dir_all(&space).await;
    }

    #[tokio::test]
    async fn keeps_two_same_name_plugins_separate() {
        let root = temp_dir("same_name");
        let space_a = temp_dir("same_name_a");
        let space_b = temp_dir("same_name_b");
        let entry_a = write_plugin(&space_a, "notes").await;
        let entry_b = write_plugin(&space_b, "notes").await;
        assert_ne!(entry_a, entry_b);
        let mut plugin_prefs = serde_json::Map::new();
        plugin_prefs.insert(
            "notes".to_string(),
            serde_json::json!({
                "enabled": true,
                "config": {"searchEndpoint": "https://legacy.example/q={query}"}
            }),
        );
        plugin_prefs.insert(
            entry_a.clone(),
            serde_json::json!({
                "enabled": true,
                "approved": true,
                "fingerprint": "hash-a",
                "config": {"searchEndpoint": "https://a.example/q={query}"}
            }),
        );
        plugin_prefs.insert(
            entry_b.clone(),
            serde_json::json!({
                "enabled": false,
                "config": {"searchEndpoint": "https://b.example/q={query}"}
            }),
        );
        write_settings(
            &root,
            &[&space_a, &space_b],
            Value::Object(plugin_prefs),
        )
        .await;

        let loaded = SettingsStore::new(root.clone()).load().await;
        let plugins = loaded.plugins.as_ref().expect("plugin preferences");
        assert!(!plugins.contains_key("notes"));
        let a = plugins.get(&entry_a).expect("first same-name plugin");
        let b = plugins.get(&entry_b).expect("second same-name plugin");
        assert!(a.enabled);
        assert_eq!(a.fingerprint.as_deref(), Some("hash-a"));
        assert_eq!(
            a.config.as_ref().and_then(|c| c.get("searchEndpoint")).and_then(|v| v.as_str()),
            Some("https://a.example/q={query}")
        );
        assert!(!b.enabled);
        assert_eq!(
            b.config.as_ref().and_then(|c| c.get("searchEndpoint")).and_then(|v| v.as_str()),
            Some("https://b.example/q={query}")
        );

        let _ = fs::remove_dir_all(&root).await;
        let _ = fs::remove_dir_all(&space_a).await;
        let _ = fs::remove_dir_all(&space_b).await;
    }

    #[tokio::test]
    async fn resets_an_ambiguous_legacy_plugin_name_instead_of_applying_it_to_both() {
        let root = temp_dir("ambiguous");
        let space_a = temp_dir("ambiguous_a");
        let space_b = temp_dir("ambiguous_b");
        let entry_a = write_plugin(&space_a, "notes").await;
        let entry_b = write_plugin(&space_b, "notes").await;
        write_settings(
            &root,
            &[&space_a, &space_b],
            serde_json::json!({"notes": {"enabled": true}}),
        )
        .await;

        let loaded = SettingsStore::new(root.clone()).load().await;
        assert!(
            loaded.plugins.is_none(),
            "an ambiguous legacy name is reset rather than applied to both plugins"
        );
        assert_ne!(entry_a, entry_b);

        let _ = fs::remove_dir_all(&root).await;
        let _ = fs::remove_dir_all(&space_a).await;
        let _ = fs::remove_dir_all(&space_b).await;
    }

    #[tokio::test]
    async fn corrupt_settings_file_is_not_overwritten_by_save() {
        let root = temp_dir("corrupt");
        let raw = "{ this is not valid json";
        fs::write(root.join("settings.json"), raw).await.unwrap();

        let store = SettingsStore::new(root.clone());
        let _loaded = store.load().await;
        let res = store
            .save(SettingsPatch {
                theme: Some(ThemeMode::Dark),
                ..Default::default()
            })
            .await;
        assert!(res.is_err(), "save must refuse to overwrite corrupt settings.json");
        let after = fs::read_to_string(root.join("settings.json")).await.unwrap();
        assert_eq!(after, raw, "original corrupt file must stay untouched");

        let _ = fs::remove_dir_all(&root).await;
    }

    #[tokio::test]
    async fn load_rejects_out_of_bounds_budgets() {
        let root = temp_dir("bad_budgets");
        fs::write(
            root.join("settings.json"),
            r#"{"version":4,"modelUrl":"http://127.0.0.1:8080/v1","budgets":{"maxSteps":999,"maxToolCalls":8,"timeoutMs":100}}"#,
        )
        .await
        .unwrap();
        let store = SettingsStore::new(root.clone());
        let loaded = store.load().await;
        let b = loaded.budgets.expect("valid maxToolCalls kept");
        assert_eq!(b.max_steps, None, "out-of-bounds maxSteps rejected");
        assert_eq!(b.max_tool_calls, Some(8), "in-bounds maxToolCalls kept");
        assert_eq!(b.timeout_ms, None, "out-of-bounds timeoutMs rejected");
        let _ = fs::remove_dir_all(&root).await;
    }
}
