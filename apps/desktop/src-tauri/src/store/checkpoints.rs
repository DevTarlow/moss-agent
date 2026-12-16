use std::collections::HashMap;
use std::path::{Path, PathBuf};

use base64::Engine;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::fs;

use crate::protocol::RestoreResult;
use crate::store::sessions::is_session_id;
use crate::tools::paths::resolve_inside_workspace;

pub const MAX_CHECKPOINT_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSnapshot {
    pub relative_path: String,
    pub existed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_existed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub id: String,
    pub session_id: String,
    pub call_id: String,
    pub tool: String,
    pub created_at: String,
    pub files: Vec<FileSnapshot>,
}

pub struct CaptureResult {
    pub checkpoint_id: String,
    pub paths: Vec<String>,
}

fn sha256_of(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

fn is_valid_checkpoint_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

pub fn checkpoint_paths_for(tool: &str, args: &HashMap<String, Value>) -> Vec<String> {
    let mut paths = Vec::new();
    let mut push = |val: Option<&Value>| {
        if let Some(s) = val.and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
            let owned = s.to_string();
            if !paths.contains(&owned) {
                paths.push(owned);
            }
        }
    };
    match tool {
        "write_file" | "edit_file" | "delete_file" => push(args.get("path")),
        "move_file" => {
            push(args.get("path"));
            push(args.get("to"));
        }
        _ => {}
    }
    paths
}

pub struct CheckpointStore {
    root: PathBuf,
}

impl CheckpointStore {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn file_path(&self, session_id: &str, checkpoint_id: &str) -> Result<PathBuf, String> {
        if !is_session_id(session_id) {
            return Err(format!("Invalid session id \"{session_id}\" for checkpoint."));
        }
        if !is_valid_checkpoint_id(checkpoint_id) {
            return Err(format!("Invalid checkpoint id \"{checkpoint_id}\"."));
        }
        Ok(self.root.join(session_id).join(format!("{checkpoint_id}.json")))
    }

    pub async fn capture(
        &self,
        session_id: &str,
        call_id: &str,
        tool: &str,
        workspace_root: &str,
        paths: &[String],
    ) -> Option<CaptureResult> {
        if !is_session_id(session_id) || paths.is_empty() || workspace_root.is_empty() {
            return None;
        }
        let checkpoint_id = uuid::Uuid::new_v4().to_string();
        let mut files = Vec::new();

        for rel in paths {
            let Ok(abs) = resolve_inside_workspace(Path::new(workspace_root), rel).await else {
                continue;
            };
            match fs::metadata(&abs).await {
                Ok(info) => {
                    if !info.is_file() {
                        continue;
                    }
                    if info.len() > MAX_CHECKPOINT_BYTES {
                        continue;
                    }
                    if let Ok(raw) = fs::read(&abs).await {
                        files.push(FileSnapshot {
                            relative_path: rel.clone(),
                            existed: true,
                            data_base64: Some(base64::engine::general_purpose::STANDARD.encode(&raw)),
                            before_sha256: Some(sha256_of(&raw)),
                            after_existed: None,
                            after_sha256: None,
                            skipped_reason: None,
                        });
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    files.push(FileSnapshot {
                        relative_path: rel.clone(),
                        existed: false,
                        data_base64: None,
                        before_sha256: None,
                        after_existed: None,
                        after_sha256: None,
                        skipped_reason: None,
                    });
                }
                Err(_) => {}
            }
        }

        if files.is_empty() {
            return None;
        }

        let captured_paths: Vec<String> = files.iter().map(|f| f.relative_path.clone()).collect();
        let record = CheckpointRecord {
            id: checkpoint_id.clone(),
            session_id: session_id.to_string(),
            call_id: call_id.to_string(),
            tool: tool.to_string(),
            created_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            files,
        };
        let dest = self.file_path(session_id, &checkpoint_id).ok()?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).await.ok()?;
        }
        let json = serde_json::to_string(&record).ok()?;
        fs::write(dest, format!("{json}\n")).await.ok()?;
        Some(CaptureResult {
            checkpoint_id,
            paths: captured_paths,
        })
    }

    pub async fn record_after(
        &self,
        session_id: &str,
        checkpoint_id: &str,
        workspace_root: &str,
    ) {
        let Some(mut record) = self.read(session_id, checkpoint_id).await else {
            return;
        };
        for file in &mut record.files {
            let Ok(abs) = resolve_inside_workspace(Path::new(workspace_root), &file.relative_path).await else {
                continue;
            };
            match fs::metadata(&abs).await {
                Ok(info) => {
                    if info.is_file() && info.len() <= MAX_CHECKPOINT_BYTES {
                        if let Ok(raw) = fs::read(&abs).await {
                            file.after_existed = Some(true);
                            file.after_sha256 = Some(sha256_of(&raw));
                        }
                    } else {
                        file.after_existed = Some(info.is_file());
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    file.after_existed = Some(false);
                }
                Err(_) => {}
            }
        }
        if let Ok(dest) = self.file_path(session_id, checkpoint_id) {
            if let Ok(json) = serde_json::to_string(&record) {
                let _ = fs::write(dest, format!("{json}\n")).await;
            }
        }
    }

    async fn read(&self, session_id: &str, checkpoint_id: &str) -> Option<CheckpointRecord> {
        let path = self.file_path(session_id, checkpoint_id).ok()?;
        let raw = fs::read_to_string(path).await.ok()?;
        serde_json::from_str(&raw).ok()
    }

    pub async fn restore(
        &self,
        session_id: &str,
        checkpoint_id: &str,
        workspace_root: &str,
        force: bool,
    ) -> RestoreResult {
        let Some(record) = self.read(session_id, checkpoint_id).await else {
            return RestoreResult {
                ok: false,
                drifted: None,
                message: Some("That undo snapshot is no longer available.".to_string()),
                restored: None,
            };
        };

        let mut targets = Vec::new();
        for file in &record.files {
            match resolve_inside_workspace(Path::new(workspace_root), &file.relative_path).await {
                Ok(abs) => targets.push((file, abs)),
                Err(msg) => {
                    return RestoreResult {
                        ok: false,
                        drifted: None,
                        message: Some(msg),
                        restored: None,
                    };
                }
            }
        }

        if !force {
            for (file, abs) in &targets {
                let Some(after_existed) = file.after_existed else {
                    continue;
                };
                match fs::read(abs).await {
                    Ok(raw) => {
                        if !after_existed {
                            return RestoreResult {
                                ok: false,
                                drifted: Some(true),
                                message: Some(format!(
                                    "\"{}\" was recreated after that tool call. Undo anyway to overwrite it?",
                                    file.relative_path
                                )),
                                restored: None,
                            };
                        }
                        if file.after_sha256.as_deref() != Some(sha256_of(&raw).as_str()) && file.after_sha256.is_some() {
                            return RestoreResult {
                                ok: false,
                                drifted: Some(true),
                                message: Some(format!(
                                    "\"{}\" has changed since that tool call. Undo anyway and overwrite those changes?",
                                    file.relative_path
                                )),
                                restored: None,
                            };
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        if after_existed {
                            return RestoreResult {
                                ok: false,
                                drifted: Some(true),
                                message: Some(format!(
                                    "\"{}\" was removed or moved after that tool call. Undo anyway to restore it?",
                                    file.relative_path
                                )),
                                restored: None,
                            };
                        }
                    }
                    Err(_) => {}
                }
            }
        }

        let mut restored = Vec::new();
        for (file, abs) in targets {
            if file.existed {
                if let Some(b64) = &file.data_base64 {
                    let bytes = match base64::engine::general_purpose::STANDARD.decode(b64) {
                        Ok(b) => b,
                        Err(e) => {
                            return RestoreResult {
                                ok: false,
                                drifted: None,
                                message: Some(e.to_string()),
                                restored: None,
                            };
                        }
                    };
                    if let Some(parent) = abs.parent() {
                        let _ = fs::create_dir_all(parent).await;
                    }
                    if let Err(e) = fs::write(&abs, bytes).await {
                        return RestoreResult {
                            ok: false,
                            drifted: None,
                            message: Some(e.to_string()),
                            restored: None,
                        };
                    }
                    restored.push(file.relative_path.clone());
                }
            } else {
                match fs::remove_file(&abs).await {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        return RestoreResult {
                            ok: false,
                            drifted: None,
                            message: Some(e.to_string()),
                            restored: None,
                        };
                    }
                }
                restored.push(file.relative_path.clone());
            }
        }

        RestoreResult {
            ok: true,
            drifted: None,
            message: None,
            restored: Some(restored),
        }
    }
}
