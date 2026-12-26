use std::path::Path;
use std::sync::Arc;

use tauri::State;

use crate::protocol::{AgentUiEvent, SessionSearchHit, SessionSummary, SessionTranscript};
use crate::state::AppState;
use crate::store::sessions::is_session_id;

/// Removes per-session auxiliary directories (`checkpoints/<id>/` and `rooms/<id>/`).
pub async fn remove_session_artifacts(data_dir: &Path, session_id: &str) -> Result<(), String> {
    if !is_session_id(session_id) {
        return Err(format!("\"{session_id}\" is not a conversation id."));
    }
    for subdir in ["checkpoints", "rooms"] {
        let path = data_dir.join(subdir).join(session_id);
        match tokio::fs::remove_dir_all(&path).await {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                eprintln!(
                    "moss-agent: failed to remove {} for session {session_id}: {err}",
                    path.display()
                );
            }
        }
    }
    Ok(())
}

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
    if !is_session_id(&session_id) {
        return Err(format!("\"{session_id}\" is not a conversation id."));
    }
    if state.engine.is_busy(&session_id).await {
        return Err("A turn is running in this conversation. Stop it, then delete the conversation.".to_string());
    }
    state.sessions.remove(&session_id).await?;
    state.engine.clear_pending_steers(&session_id).await;
    remove_session_artifacts(&state.data_dir, &session_id).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remove_session_artifacts_rejects_traversal_and_cleans_dirs() {
        let root = std::env::temp_dir().join(format!("moss-sess-art-{}", uuid::Uuid::new_v4()));
        let sid = uuid::Uuid::new_v4().to_string();
        let ckpt = root.join("checkpoints").join(&sid);
        let room = root.join("rooms").join(&sid);
        tokio::fs::create_dir_all(&ckpt).await.unwrap();
        tokio::fs::create_dir_all(&room).await.unwrap();

        assert!(remove_session_artifacts(&root, "../escape").await.is_err());
        remove_session_artifacts(&root, &sid).await.unwrap();
        assert!(!ckpt.exists());
        assert!(!room.exists());
        let _ = tokio::fs::remove_dir_all(&root).await;
    }
}
