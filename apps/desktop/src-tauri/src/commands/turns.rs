use std::sync::Arc;

use chrono::Utc;
use serde::Serialize;
use tauri::State;

use crate::engine::turn::StartTurnInput;
use crate::protocol::{
    bot_of, space_of, AgentUiEvent, RestoreResult, SessionEvent, SessionKind, SessionTranscript,
    TurnMode,
};
use crate::store::memory::capture_personal;
use crate::store::settings::workspace_in;
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartResult {
    pub session_id: String,
}

#[tauri::command]
pub async fn turn_start(
    state: State<'_, Arc<AppState>>,
    session_id: Option<String>,
    text: String,
    space_id: Option<String>,
    bot_id: Option<String>,
    mode: Option<TurnMode>,
) -> Result<TurnStartResult, String> {
    if text.trim().is_empty() {
        return Err("A turn needs a message.".to_string());
    }

    let current = state.settings.load().await;
    let existing_events = match session_id.as_deref() {
        Some(sid) => state.sessions.read(sid).await?,
        None => Vec::new(),
    };
    let is_room = existing_events.iter().any(|e| {
        matches!(
            e,
            SessionEvent::SessionCreated {
                kind: Some(SessionKind::Room),
                ..
            }
        )
    });
    let turn_mode = mode.unwrap_or(TurnMode::Normal);

    if let (Some(sid), true) = (session_id.as_deref(), is_room) {
        let lead_bot_id = existing_events.iter().find_map(|e| match e {
            SessionEvent::SessionCreated { lead_bot_id, .. } => lead_bot_id.clone(),
            _ => None,
        });
        let lead_bot = state.bots.resolve_bot(lead_bot_id.as_deref()).await;
        if state
            .engine
            .can_capture_personal(Some(&lead_bot.id), turn_mode, None)
            .await
        {
            capture_personal(&state.memory, &text).await;
        }
        state.engine.compact_if_needed(sid).await;
        state.team.send_room_message(sid, &text, turn_mode).await?;
        state.emit_event(AgentUiEvent::SessionChanged {
            session_id: sid.to_string(),
        });
        return Ok(TurnStartResult {
            session_id: sid.to_string(),
        });
    }

    let wanted_bot_id = bot_id
        .filter(|s| !s.is_empty())
        .or_else(|| bot_of(&existing_events).map(str::to_string));
    let bot = state.bots.resolve_bot(wanted_bot_id.as_deref()).await;
    let resolved_space_id = space_id
        .filter(|s| !s.is_empty())
        .or(bot.default_space_id)
        .or(current.active_space_id)
        .or_else(|| current.spaces.first().map(|s| s.id.clone()));

    if state
        .engine
        .can_capture_personal(Some(&bot.id), turn_mode, resolved_space_id.as_deref())
        .await
    {
        capture_personal(&state.memory, &text).await;
    }
    if let Some(ref sid) = session_id {
        state.engine.compact_if_needed(sid).await;
    }

    let opened_id = session_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    if session_id.is_none() {
        state.emit_event(AgentUiEvent::SessionOpened {
            session_id: opened_id.clone(),
        });
    }

    let final_sid = state
        .engine
        .start(StartTurnInput {
            session_id: Some(opened_id),
            text,
            space_id: resolved_space_id,
            bot_id: Some(bot.id),
            agent_name: Some(bot.name),
            session_meta: None,
            skip_user_message: false,
            mode: Some(turn_mode),
        })
        .await?;

    state.emit_event(AgentUiEvent::SessionChanged {
        session_id: final_sid.clone(),
    });
    Ok(TurnStartResult {
        session_id: final_sid,
    })
}

#[tauri::command]
pub async fn turn_answer_question(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    call_id: String,
    answer: String,
) -> Result<(), String> {
    state
        .engine
        .answer_question(&session_id, &call_id, &answer)
        .await?;
    state.emit_event(AgentUiEvent::SessionChanged { session_id });
    Ok(())
}

#[tauri::command]
pub async fn turn_steer(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    text: String,
) -> Result<bool, String> {
    if text.trim().is_empty() {
        return Err("A turn needs a message.".to_string());
    }
    Ok(state.engine.steer(&session_id, &text).await)
}

#[tauri::command]
pub async fn turn_dismiss_interrupted(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> Result<SessionTranscript, String> {
    let transcript = state.engine.dismiss_interrupted(&session_id).await?;
    state.emit_event(AgentUiEvent::SessionChanged { session_id });
    Ok(transcript)
}

#[tauri::command]
pub async fn turn_approve(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    call_id: String,
    confirmed: bool,
) -> Result<(), String> {
    state
        .engine
        .approve(&session_id, &call_id, confirmed)
        .await?;
    state.emit_event(AgentUiEvent::SessionChanged { session_id });
    Ok(())
}

#[tauri::command]
pub async fn turn_abort(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> Result<bool, String> {
    Ok(state.engine.abort(&session_id).await)
}

#[tauri::command]
pub async fn checkpoints_undo(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    checkpoint_id: String,
    force: Option<bool>,
) -> Result<RestoreResult, String> {
    if checkpoint_id.trim().is_empty() {
        return Err("Undo needs a checkpoint id.".to_string());
    }
    let events = state.sessions.read(&session_id).await?;
    let sid = space_of(&events);
    let current = state.settings.load().await;
    let Some(root) = workspace_in(&current, sid) else {
        return Ok(RestoreResult {
            ok: false,
            drifted: None,
            message: Some("This conversation’s Space is no longer available.".to_string()),
            restored: None,
        });
    };
    let res = state
        .checkpoints
        .restore(&session_id, &checkpoint_id, &root, force.unwrap_or(false))
        .await;
    if res.ok {
        let ev = SessionEvent::CheckpointReverted {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.clone(),
            at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            checkpoint_id,
            paths: res.restored.clone().unwrap_or_default(),
        };
        state
            .sessions
            .append(&session_id, std::slice::from_ref(&ev))
            .await?;
        state.emit_event(AgentUiEvent::TurnEvent {
            session_id: session_id.clone(),
            event: ev,
        });
        state.emit_event(AgentUiEvent::SessionChanged { session_id });
    }
    Ok(res)
}
