use std::sync::Arc;

use tauri::State;

use crate::protocol::{AgentUiEvent, SessionSearchHit, SessionSummary, SessionTranscript};
use crate::state::AppState;

const RENAME_MAX: usize = 80;

async fn listed_with_running(state: &AppState) -> Vec<SessionSummary> {
    let mut rows = state.sessions.list().await;
    for row in &mut rows {
        row.running = state.engine.is_running(&row.id).await;
    }
    rows
}

#[tauri::command]
pub async fn sessions_list(state: State<'_, Arc<AppState>>) -> Result<Vec<SessionSummary>, String> {
    Ok(listed_with_running(&state).await)
}

#[tauri::command]
pub async fn sessions_get(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> Result<SessionTranscript, String> {
    if session_id.is_empty() {
        return Err("That call needs a conversation id.".to_string());
    }
    state.engine.transcript(&session_id).await
}

#[tauri::command]
pub async fn sessions_rename(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    title: String,
) -> Result<Vec<SessionSummary>, String> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err("A conversation needs a name.".to_string());
    }
    let clipped: String = trimmed.chars().take(RENAME_MAX).collect();
    state.sessions.rename(&session_id, &clipped).await?;
    state.emit_event(AgentUiEvent::SessionChanged { session_id });
    Ok(listed_with_running(&state).await)
}

#[tauri::command]
pub async fn sessions_archive(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    archived: bool,
) -> Result<Vec<SessionSummary>, String> {
    state.sessions.archive(&session_id, archived).await?;
    state.emit_event(AgentUiEvent::SessionChanged { session_id });
    Ok(listed_with_running(&state).await)
}

#[tauri::command]
pub async fn sessions_remove(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> Result<Vec<SessionSummary>, String> {
    if state.engine.is_running(&session_id).await {
        return Err("A turn is running in this conversation. Stop it, then delete the conversation.".to_string());
    }
    state.sessions.remove(&session_id).await?;
    state.emit_event(AgentUiEvent::SessionChanged { session_id });
    Ok(listed_with_running(&state).await)
}

#[tauri::command]
pub async fn sessions_search(
    state: State<'_, Arc<AppState>>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<SessionSearchHit>, String> {
    Ok(state.sessions.search(&query, limit.unwrap_or(20)).await)
}
