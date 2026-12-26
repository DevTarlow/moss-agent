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
use crate::tools::paths::{atomic_write, resolve_inside_workspace};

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
        let json = serde_json::to_string(&record).ok()?;
        let payload = format!("{json}\n");
        atomic_write(&dest, payload.as_bytes()).await.ok()?;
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
                let payload = format!("{json}\n");
                let _ = atomic_write(&dest, payload.as_bytes()).await;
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
                    if let Err(e) = atomic_write(&abs, &bytes).await {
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

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("{prefix}_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn undo_matrix_write_move_delete_drift_and_missing_space() {
        let cp_dir = TempDir::new("moss_cp_store");
        let space = TempDir::new("moss_cp_space");
        let store = CheckpointStore::new(cp_dir.0.clone());
        let sid = uuid::Uuid::new_v4().to_string();
        let root = space.0.to_string_lossy().to_string();

        // 1. write_file new -> undo removes it
        let cap_new = store
            .capture(&sid, "c1", "write_file", &root, &["new.txt".to_string()])
            .await
            .unwrap();
        fs::write(space.0.join("new.txt"), "hello").await.unwrap();
        store.record_after(&sid, &cap_new.checkpoint_id, &root).await;
        let res = store.restore(&sid, &cap_new.checkpoint_id, &root, false).await;
        assert!(res.ok);
        assert!(fs::metadata(space.0.join("new.txt")).await.is_err());

        // 2. write_file overwrite -> undo restores old content
        fs::write(space.0.join("ow.txt"), "before").await.unwrap();
        let cap_ow = store
            .capture(&sid, "c2", "write_file", &root, &["ow.txt".to_string()])
            .await
            .unwrap();
        fs::write(space.0.join("ow.txt"), "after").await.unwrap();
        store.record_after(&sid, &cap_ow.checkpoint_id, &root).await;
        let res = store.restore(&sid, &cap_ow.checkpoint_id, &root, false).await;
        assert!(res.ok);
        assert_eq!(fs::read_to_string(space.0.join("ow.txt")).await.unwrap(), "before");

        // 3. drift check -> blocks without force, succeeds with force
        fs::write(space.0.join("ow.txt"), "after").await.unwrap();
        store.record_after(&sid, &cap_ow.checkpoint_id, &root).await;
        fs::write(space.0.join("ow.txt"), "user-edited").await.unwrap();
        let drifted = store.restore(&sid, &cap_ow.checkpoint_id, &root, false).await;
        assert!(!drifted.ok);
        assert_eq!(drifted.drifted, Some(true));
        let forced = store.restore(&sid, &cap_ow.checkpoint_id, &root, true).await;
        assert!(forced.ok);
        assert_eq!(fs::read_to_string(space.0.join("ow.txt")).await.unwrap(), "before");

        // 4. move_file -> undo restores source and removes dest
        fs::write(space.0.join("a.txt"), "move-me").await.unwrap();
        let cap_mv = store
            .capture(
                &sid,
                "c3",
                "move_file",
                &root,
                &["a.txt".to_string(), "b.txt".to_string()],
            )
            .await
            .unwrap();
        fs::rename(space.0.join("a.txt"), space.0.join("b.txt")).await.unwrap();
        store.record_after(&sid, &cap_mv.checkpoint_id, &root).await;
        let res = store.restore(&sid, &cap_mv.checkpoint_id, &root, false).await;
        assert!(res.ok);
        assert_eq!(fs::read_to_string(space.0.join("a.txt")).await.unwrap(), "move-me");
        assert!(fs::metadata(space.0.join("b.txt")).await.is_err());

        // 5. delete_file -> undo recreates deleted file
        let cap_del = store
            .capture(&sid, "c4", "delete_file", &root, &["a.txt".to_string()])
            .await
            .unwrap();
        fs::remove_file(space.0.join("a.txt")).await.unwrap();
        store.record_after(&sid, &cap_del.checkpoint_id, &root).await;
        let res = store.restore(&sid, &cap_del.checkpoint_id, &root, false).await;
        assert!(res.ok);
        assert_eq!(fs::read_to_string(space.0.join("a.txt")).await.unwrap(), "move-me");

        // 6. missing Space root returns None on capture
        let empty = store
            .capture(&sid, "c5", "write_file", "", &["x.txt".to_string()])
            .await;
        assert!(empty.is_none());
    }
}
