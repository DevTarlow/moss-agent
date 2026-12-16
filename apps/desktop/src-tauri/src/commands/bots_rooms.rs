use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::oneshot;

use crate::commands::settings::{MemoryGetResult, MemorySetResult};
use crate::engine::team::CreateRoomInput;
use crate::protocol::{
    AgentUiEvent, BotAccentColor, BotProfile, BotTemplate, BudgetSettings, PermissionPreset,
    RoomInfo,
};
use crate::state::AppState;
use crate::store::bots::{
    bot_templates, CreateBotAvatar, CreateBotInput, UpdateBotPatch, DEFAULT_BOT_ID,
};

#[derive(Serialize)]
pub struct BotsListResult {
    pub bots: Vec<BotProfile>,
    pub templates: Vec<BotTemplate>,
}

#[tauri::command]
pub async fn bots_list(state: State<'_, Arc<AppState>>) -> Result<BotsListResult, String> {
    Ok(BotsListResult {
        bots: state.bots.list().await,
        templates: bot_templates(),
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn bots_create(
    state: State<'_, Arc<AppState>>,
    id: Option<String>,
    name: String,
    role: Option<String>,
    avatar: Option<CreateBotAvatar>,
    instructions: Option<String>,
    is_main: Option<bool>,
    default_space_id: Option<String>,
    endpoint_id: Option<String>,
    sampling_mode: Option<String>,
    permission_preset: Option<PermissionPreset>,
    enabled_plugins: Option<Vec<String>>,
    budgets: Option<BudgetSettings>,
) -> Result<BotProfile, String> {
    let _ = None::<BotAccentColor>;
    state
        .bots
        .create(CreateBotInput {
            id,
            name,
            role,
            avatar,
            instructions,
            is_main,
            default_space_id,
            endpoint_id,
            sampling_mode,
            permission_preset,
            enabled_plugins,
            budgets,
        })
        .await
}

#[tauri::command]
pub async fn bots_update(
    state: State<'_, Arc<AppState>>,
    bot_id: String,
    patch: UpdateBotPatch,
) -> Result<BotProfile, String> {
    state.bots.update(bot_id.trim(), patch).await
}

#[tauri::command]
pub async fn bots_remove(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    bot_id: String,
) -> Result<Vec<BotProfile>, String> {
    let id = bot_id.trim();
    let Some(target) = state.bots.get(id).await else {
        return Ok(state.bots.list().await);
    };
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .message("Its profile and private memory file will be removed. Past conversations stay readable in the rail.")
        .title(format!("Delete bot \"{}\"?", target.name))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            format!("Delete {}", target.name),
            "Keep it".to_string(),
        ))
        .show(move |confirmed| {
            let _ = tx.send(confirmed);
        });
    if rx.await.unwrap_or(false) {
        state.bots.remove(id).await?;
    }
    Ok(state.bots.list().await)
}

#[tauri::command]
pub async fn bots_memory_get(
    state: State<'_, Arc<AppState>>,
    bot_id: String,
) -> Result<MemoryGetResult, String> {
    let id = if bot_id.trim().is_empty() {
        DEFAULT_BOT_ID
    } else {
        bot_id.trim()
    };
    let mem = state.bots.memory_store_for(id)?;
    Ok(MemoryGetResult {
        text: mem.read().await,
        path: mem.file_path(),
    })
}

#[tauri::command]
pub async fn bots_memory_set(
    state: State<'_, Arc<AppState>>,
    bot_id: String,
    text: String,
) -> Result<MemorySetResult, String> {
    let id = if bot_id.trim().is_empty() {
        DEFAULT_BOT_ID
    } else {
        bot_id.trim()
    };
    let mem = state.bots.memory_store_for(id)?;
    mem.save(&text).await?;
    Ok(MemorySetResult {
        text: mem.read().await,
    })
}

#[tauri::command]
pub async fn rooms_create(
    state: State<'_, Arc<AppState>>,
    name: String,
    space_id: Option<String>,
    member_bot_ids: Vec<String>,
    lead_bot_id: Option<String>,
) -> Result<RoomInfo, String> {
    let created = state
        .team
        .create_room(CreateRoomInput {
            name,
            space_id,
            member_bot_ids,
            lead_bot_id,
        })
        .await?;
    state.emit_event(AgentUiEvent::SessionChanged {
        session_id: created.session_id.clone(),
    });
    Ok(created)
}

#[tauri::command]
pub async fn rooms_memory_get(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> Result<MemoryGetResult, String> {
    if session_id.is_empty() {
        return Err("That call needs a conversation id.".to_string());
    }
    let mem = state.team.room_memory_for(&session_id);
    Ok(MemoryGetResult {
        text: mem.read().await,
        path: mem.file_path(),
    })
}

#[tauri::command]
pub async fn rooms_memory_set(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    text: String,
) -> Result<MemorySetResult, String> {
    if session_id.is_empty() {
        return Err("That call needs a conversation id.".to_string());
    }
    let mem = state.team.room_memory_for(&session_id);
    mem.save(&text).await?;
    Ok(MemorySetResult {
        text: mem.read().await,
    })
}
