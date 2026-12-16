use std::path::Path;
use std::sync::Arc;

use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tokio::fs;
use tokio::io::AsyncReadExt;
use tokio::sync::oneshot;

use crate::protocol::{FilePreview, SpaceSummary, SpaceTree, SpaceTreeEntry, SpacesInfo};
use crate::state::AppState;
use crate::tools::paths::resolve_inside_workspace;

const TREE_CAP: usize = 500;
const SPACE_NAME_MAX: usize = 60;
const MAX_PREVIEW_BYTES: usize = 16_384;

async fn build_spaces_info(state: &AppState) -> SpacesInfo {
    let current = state.settings.load().await;
    let mut spaces = Vec::new();
    for space in &current.spaces {
        match fs::metadata(&space.path).await {
            Ok(meta) => {
                if meta.is_dir() {
                    spaces.push(SpaceSummary {
                        id: space.id.clone(),
                        name: space.name.clone(),
                        path: space.path.clone(),
                        exists: true,
                        problem: None,
                    });
                } else {
                    spaces.push(SpaceSummary {
                        id: space.id.clone(),
                        name: space.name.clone(),
                        path: space.path.clone(),
                        exists: false,
                        problem: Some("That path is a file now, not a folder.".to_string()),
                    });
                }
            }
            Err(err) => {
                spaces.push(SpaceSummary {
                    id: space.id.clone(),
                    name: space.name.clone(),
                    path: space.path.clone(),
                    exists: false,
                    problem: Some(format!("Could not find that folder: {err}")),
                });
            }
        }
    }
    let wanted = current
        .active_space_id
        .as_deref()
        .or_else(|| current.spaces.first().map(|s| s.id.as_str()));
    let active_id = wanted
        .filter(|w| spaces.iter().any(|s| s.id == *w))
        .map(str::to_string)
        .or_else(|| spaces.first().map(|s| s.id.clone()));
    SpacesInfo { spaces, active_id }
}

#[tauri::command]
pub async fn spaces_list(state: State<'_, Arc<AppState>>) -> Result<SpacesInfo, String> {
    Ok(build_spaces_info(&state).await)
}

#[tauri::command]
pub async fn spaces_add(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<SpacesInfo, String> {
    let (tx, rx) = oneshot::channel();
    app.dialog()
        .file()
        .set_title("Add a folder Moss may work in")
        .pick_folder(move |folder| {
            let _ = tx.send(folder);
        });

    if let Ok(Some(file_path)) = rx.await {
        if let Ok(path) = file_path.into_path() {
            state.settings.add_space(&path.to_string_lossy()).await?;
        }
    }
    Ok(build_spaces_info(&state).await)
}

#[tauri::command]
pub async fn spaces_remove(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    space_id: String,
) -> Result<SpacesInfo, String> {
    let current = state.settings.load().await;
    let Some(space) = current.spaces.iter().find(|s| s.id == space_id) else {
        return Ok(build_spaces_info(&state).await);
    };
    let filed_count = state
        .sessions
        .list()
        .await
        .into_iter()
        .filter(|s| s.space_id.as_deref() == Some(space_id.as_str()))
        .count();
    let count_line = if filed_count == 0 {
        "No conversation is filed under it.".to_string()
    } else {
        format!(
            "{filed_count} conversation{} stay where they are under \"No folder\" and lose their file tools until this path is added again.",
            if filed_count == 1 { "" } else { "s" }
        )
    };
    let detail = format!("{}\n\n{count_line}\n\nNothing on disk is removed.", space.path);

    let (tx, rx) = oneshot::channel();
    app.dialog()
        .message(detail)
        .title(format!("Forget {}?", space.name))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Forget the folder".to_string(),
            "Keep it".to_string(),
        ))
        .show(move |confirmed| {
            let _ = tx.send(confirmed);
        });

    if rx.await.unwrap_or(false) {
        state.settings.remove_space(&space_id).await?;
    }
    Ok(build_spaces_info(&state).await)
}

#[tauri::command]
pub async fn spaces_select(
    state: State<'_, Arc<AppState>>,
    space_id: String,
) -> Result<SpacesInfo, String> {
    state
        .settings
        .save(crate::store::settings::SettingsPatch {
            active_space_id: Some(space_id),
            ..Default::default()
        })
        .await?;
    Ok(build_spaces_info(&state).await)
}

#[tauri::command]
pub async fn spaces_rename(
    state: State<'_, Arc<AppState>>,
    space_id: String,
    name: String,
) -> Result<SpacesInfo, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("A folder needs a name.".to_string());
    }
    let clipped: String = trimmed.chars().take(SPACE_NAME_MAX).collect();
    state.settings.rename_space(&space_id, &clipped).await?;
    Ok(build_spaces_info(&state).await)
}

#[tauri::command]
pub async fn spaces_move(
    state: State<'_, Arc<AppState>>,
    space_id: String,
    to_index: i64,
) -> Result<SpacesInfo, String> {
    state.settings.move_space(&space_id, to_index).await?;
    Ok(build_spaces_info(&state).await)
}

#[tauri::command]
pub async fn spaces_reveal(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    space_id: String,
) -> Result<(), String> {
    let current = state.settings.load().await;
    let Some(space) = current.spaces.iter().find(|s| s.id == space_id) else {
        return Err("That folder is not one of this install’s spaces.".to_string());
    };
    app.opener()
        .reveal_item_in_dir(&space.path)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn spaces_tree(
    state: State<'_, Arc<AppState>>,
    space_id: String,
    path: Option<String>,
) -> Result<SpaceTree, String> {
    let current = state.settings.load().await;
    let Some(space) = current.spaces.iter().find(|s| s.id == space_id) else {
        return Err("That folder is not one of this install’s spaces.".to_string());
    };
    let rel = path.as_deref().unwrap_or(".");
    let directory = match resolve_inside_workspace(Path::new(&space.path), rel).await {
        Ok(d) => d,
        Err(problem) => {
            return Ok(SpaceTree {
                path: path.unwrap_or_else(|| space.path.clone()),
                entries: Vec::new(),
                more: None,
                problem: Some(problem),
            });
        }
    };

    let Ok(mut rd) = fs::read_dir(&directory).await else {
        return Ok(SpaceTree {
            path: directory.to_string_lossy().to_string(),
            entries: Vec::new(),
            more: None,
            problem: Some("Could not read that folder.".to_string()),
        });
    };

    let mut raw_entries = Vec::new();
    while let Ok(Some(entry)) = rd.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        let ft = entry.file_type().await.ok();
        let link = ft.as_ref().map(|t| t.is_symlink()).unwrap_or(false);
        let mut dir = ft.as_ref().map(|t| t.is_dir()).unwrap_or(false);
        if link {
            let full = directory.join(&name);
            dir = match resolve_inside_workspace(Path::new(&space.path), &full.to_string_lossy()).await {
                Ok(resolved) => fs::metadata(resolved).await.map(|m| m.is_dir()).unwrap_or(false),
                Err(_) => false,
            };
        }
        raw_entries.push(SpaceTreeEntry { name, dir, link });
    }

    raw_entries.sort_by(|a, b| match (a.dir, b.dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    let total = raw_entries.len();
    let shown: Vec<SpaceTreeEntry> = raw_entries.into_iter().take(TREE_CAP).collect();
    let more = if total > shown.len() {
        Some(total - shown.len())
    } else {
        None
    };

    Ok(SpaceTree {
        path: directory.to_string_lossy().to_string(),
        entries: shown,
        more,
        problem: None,
    })
}

#[tauri::command]
pub async fn spaces_read_preview(
    state: State<'_, Arc<AppState>>,
    space_id: String,
    path: String,
) -> Result<FilePreview, String> {
    let rel_path = path.trim();
    if rel_path.is_empty() {
        return Err("A file path is required.".to_string());
    }
    let current = state.settings.load().await;
    let Some(space) = current.spaces.iter().find(|s| s.id == space_id) else {
        return Ok(FilePreview {
            path: rel_path.to_string(),
            text: String::new(),
            bytes: 0,
            truncated: false,
            binary: None,
            problem: Some("That folder is not one of this install’s spaces.".to_string()),
        });
    };
    let abs = match resolve_inside_workspace(Path::new(&space.path), rel_path).await {
        Ok(p) => p,
        Err(e) => {
            return Ok(FilePreview {
                path: rel_path.to_string(),
                text: String::new(),
                bytes: 0,
                truncated: false,
                binary: None,
                problem: Some(e),
            });
        }
    };
    let meta = match fs::metadata(&abs).await {
        Ok(m) => m,
        Err(e) => {
            return Ok(FilePreview {
                path: rel_path.to_string(),
                text: String::new(),
                bytes: 0,
                truncated: false,
                binary: None,
                problem: Some(e.to_string()),
            });
        }
    };
    if !meta.is_file() {
        return Ok(FilePreview {
            path: rel_path.to_string(),
            text: String::new(),
            bytes: 0,
            truncated: false,
            binary: None,
            problem: Some("Not a regular file.".to_string()),
        });
    }
    let mut file = match fs::File::open(&abs).await {
        Ok(f) => f,
        Err(e) => {
            return Ok(FilePreview {
                path: rel_path.to_string(),
                text: String::new(),
                bytes: 0,
                truncated: false,
                binary: None,
                problem: Some(e.to_string()),
            });
        }
    };
    let to_read = (meta.len() as usize).min(MAX_PREVIEW_BYTES);
    let mut buf = vec![0u8; to_read];
    let n = file.read(&mut buf).await.unwrap_or(0);
    buf.truncate(n);
    let check_len = buf.len().min(4096);
    if buf[..check_len].contains(&0) {
        return Ok(FilePreview {
            path: rel_path.to_string(),
            text: String::new(),
            bytes: meta.len(),
            truncated: false,
            binary: Some(true),
            problem: None,
        });
    }
    Ok(FilePreview {
        path: rel_path.to_string(),
        text: String::from_utf8_lossy(&buf).to_string(),
        bytes: meta.len(),
        truncated: meta.len() > MAX_PREVIEW_BYTES as u64,
        binary: None,
        problem: None,
    })
}
