use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::plugins::discord::DISCORD_PLUGIN_NAME;
use crate::plugins::loader::plugin_preference_key;
use crate::plugins::PluginHost;
use crate::protocol::{ChannelAdapterInfo, ChannelBinding, PluginPreference, PluginSummary};
use crate::state::AppState;
use crate::store::settings::SettingsPatch;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginsListResult {
    pub plugins: Vec<PluginSummary>,
    pub plugins_dir: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelsResult {
    pub bindings: Vec<ChannelBinding>,
    pub adapters: Vec<ChannelAdapterInfo>,
    pub discord_token_saved: bool,
}

#[tauri::command]
pub async fn plugins_list(state: State<'_, Arc<AppState>>) -> Result<PluginsListResult, String> {
    let (plugins, plugins_dir) = state.plugins.reconcile(false).await;
    Ok(PluginsListResult {
        plugins,
        plugins_dir,
    })
}

#[tauri::command]
pub async fn plugins_set_enabled(
    state: State<'_, Arc<AppState>>,
    name: String,
    key: Option<String>,
    enabled: bool,
    approve: Option<bool>,
    config: Option<HashMap<String, Value>>,
) -> Result<PluginsListResult, String> {
    let name = name.trim().to_string();
    let requested_key = key.as_deref().map(str::trim).unwrap_or("").to_string();
    if name.is_empty() && requested_key.is_empty() {
        return Err("Plugin name is required.".to_string());
    }
    let current = state.settings.load().await;
    let is_builtin =
        PluginHost::is_builtin_name(&name) || PluginHost::is_builtin_name(&requested_key);

    let mut preference_key = if requested_key.is_empty() {
        name.clone()
    } else {
        requested_key.clone()
    };
    let mut discovered = None;
    if !is_builtin {
        let all = state.plugins.discover_all().await;
        discovered = if !requested_key.is_empty() {
            all.into_iter()
                .find(|item| plugin_preference_key(item) == requested_key)
        } else {
            all.into_iter().find(|item| item.name == name)
        };
        if let Some(ref item) = discovered {
            preference_key = plugin_preference_key(item);
        }
    }

    let prev = current.plugins.as_ref().and_then(|map| {
        map.get(&preference_key).or_else(|| {
            if preference_key == name {
                map.get(&name)
            } else {
                None
            }
        })
    });

    let approving = approve == Some(true);
    let next_approved = if approving {
        Some(true)
    } else {
        prev.and_then(|p| p.approved)
    };
    let fingerprint = if approving && discovered.as_ref().is_some_and(|d| d.requires_approval) {
        discovered.as_ref().and_then(|d| d.entry_hash.clone())
    } else {
        prev.and_then(|p| p.fingerprint.clone())
    };
    let has_new_config = config.is_some();
    let next_config = config.or_else(|| prev.and_then(|p| p.config.clone()));

    let mut patch_map = HashMap::new();
    patch_map.insert(
        preference_key,
        PluginPreference {
            enabled,
            approved: next_approved,
            fingerprint,
            config: next_config,
        },
    );
    state
        .settings
        .save(SettingsPatch {
            plugins: Some(patch_map),
            ..Default::default()
        })
        .await?;

    let (plugins, plugins_dir) = state.plugins.reconcile(has_new_config).await;
    Ok(PluginsListResult {
        plugins,
        plugins_dir,
    })
}

#[tauri::command]
pub async fn plugins_reload(state: State<'_, Arc<AppState>>) -> Result<PluginsListResult, String> {
    let (plugins, plugins_dir) = state.plugins.reconcile(true).await;
    Ok(PluginsListResult {
        plugins,
        plugins_dir,
    })
}

#[tauri::command]
pub async fn channels_list(state: State<'_, Arc<AppState>>) -> Result<ChannelsResult, String> {
    let current = state.settings.load().await;
    state.plugins.sync_channels(&current).await;
    let token = state.secrets.resolve(Some("keychain:discord"));
    Ok(ChannelsResult {
        bindings: current.channels.unwrap_or_default(),
        adapters: state.plugins.discord.list_adapters().await,
        discord_token_saved: token.is_some_and(|t| !t.is_empty()),
    })
}

#[tauri::command]
pub async fn channels_save(
    state: State<'_, Arc<AppState>>,
    bindings: Vec<ChannelBinding>,
    discord_token: Option<String>,
) -> Result<ChannelsResult, String> {
    let raw_token = discord_token.as_deref().map(str::trim).unwrap_or("");
    let mut plugin_patch = None;
    if !raw_token.is_empty() {
        state.secrets.set("discord", raw_token)?;
        let current = state.settings.load().await;
        let prev = current
            .plugins
            .as_ref()
            .and_then(|p| p.get(DISCORD_PLUGIN_NAME));
        let mut cfg = prev.and_then(|p| p.config.clone()).unwrap_or_default();
        cfg.insert("authRef".to_string(), Value::String("keychain:discord".to_string()));
        let mut map = HashMap::new();
        map.insert(
            DISCORD_PLUGIN_NAME.to_string(),
            PluginPreference {
                enabled: prev.map(|p| p.enabled).unwrap_or(true),
                approved: prev.and_then(|p| p.approved),
                fingerprint: prev.and_then(|p| p.fingerprint.clone()),
                config: Some(cfg),
            },
        );
        plugin_patch = Some(map);
    }

    let saved = state
        .settings
        .save(SettingsPatch {
            channels: Some(bindings),
            plugins: plugin_patch,
            ..Default::default()
        })
        .await?;
    state.plugins.reconcile(!raw_token.is_empty()).await;
    let token = state.secrets.resolve(Some("keychain:discord"));
    Ok(ChannelsResult {
        bindings: saved.channels.unwrap_or_default(),
        adapters: state.plugins.discord.list_adapters().await,
        discord_token_saved: token.is_some_and(|t| !t.is_empty()),
    })
}
