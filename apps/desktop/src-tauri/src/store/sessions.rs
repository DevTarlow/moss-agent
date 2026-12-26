use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use chrono::{DateTime, Utc};
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

use crate::protocol::{
    pending_gates_in, pending_questions_in, SessionEvent, SessionKind, SessionSearchHit,
    SessionSummary,
};

pub fn is_session_id(candidate: &str) -> bool {
    uuid::Uuid::parse_str(candidate)
        .map(|u| candidate.len() == 36 && u.to_string().eq_ignore_ascii_case(candidate))
        .unwrap_or(false)
}

#[derive(Clone)]
struct CachedSummary {
    mtime_nanos: u128,
    size: u64,
    summary: SessionSummary,
}

pub struct FileSessionStore {
    root: PathBuf,
    queues: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    summaries: Mutex<HashMap<String, CachedSummary>>,
}

impl FileSessionStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            queues: Mutex::new(HashMap::new()),
            summaries: Mutex::new(HashMap::new()),
        }
    }

    pub fn file_path(&self, session_id: &str) -> Result<PathBuf, String> {
        if !is_session_id(session_id) {
            return Err(format!("\"{session_id}\" is not a conversation id."));
        }
        Ok(self.root.join(format!("{session_id}.jsonl")))
    }

    async fn session_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut map = self.queues.lock().await;
        map.entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn read(&self, session_id: &str) -> Result<Vec<SessionEvent>, String> {
        let path = self.file_path(session_id)?;
        let body = match fs::read_to_string(&path).await {
            Ok(b) => b,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => {
                return Err(format!("Could not read this conversation: {err}"));
            }
        };

        let mut events = Vec::new();
        for (idx, line) in body.split('\n').enumerate() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let val: serde_json::Value = serde_json::from_str(trimmed).map_err(|_| {
                format!(
                    "This conversation is damaged at line {}: it is not JSON.",
                    idx + 1
                )
            })?;
            let ev: SessionEvent = serde_json::from_value(val).map_err(|err| {
                format!("This conversation is damaged at line {}: {err}.", idx + 1)
            })?;
            events.push(ev);
        }
        Ok(events)
    }

    pub async fn append(&self, session_id: &str, events: &[SessionEvent]) -> Result<(), String> {
        if events.is_empty() {
            return Ok(());
        }
        let path = self.file_path(session_id)?;
        let lock = self.session_lock(session_id).await;
        let _guard = lock.lock().await;

        let mut buf = String::new();
        for ev in events {
            let line = serde_json::to_string(ev).map_err(|e| e.to_string())?;
            buf.push_str(&line);
            buf.push('\n');
        }
        fs::create_dir_all(&self.root)
            .await
            .map_err(|e| e.to_string())?;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .await
            .map_err(|e| e.to_string())?;
        file.write_all(buf.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        file.flush().await.map_err(|e| e.to_string())?;
        file.sync_all().await.map_err(|e| e.to_string())?;
        self.summaries.lock().await.remove(session_id);
        Ok(())
    }

    pub async fn rename(&self, session_id: &str, title: &str) -> Result<(), String> {
        let ev = SessionEvent::SessionRenamed {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            title: title.to_string(),
        };
        self.append(session_id, &[ev]).await
    }

    pub async fn archive(&self, session_id: &str, archived: bool) -> Result<(), String> {
        let ev = SessionEvent::SessionArchived {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            archived,
        };
        self.append(session_id, &[ev]).await
    }

    pub async fn remove(&self, session_id: &str) -> Result<(), String> {
        let path = self.file_path(session_id)?;
        let res = match fs::remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("Could not delete this conversation: {err}")),
        };
        if res.is_ok() {
            self.summaries.lock().await.remove(session_id);
            self.queues.lock().await.remove(session_id);
        }
        res
    }

    pub async fn list(&self) -> Vec<SessionSummary> {
        let Ok(mut entries) = fs::read_dir(&self.root).await else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let mut present = HashSet::new();

        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let Some(session_id) = name_str.strip_suffix(".jsonl") else {
                continue;
            };
            if !is_session_id(session_id) {
                continue;
            }
            let Ok(meta) = entry.metadata().await else {
                continue;
            };
            let mtime_nanos = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let size = meta.len();
            let updated_at = meta
                .modified()
                .ok()
                .map(|t| DateTime::<Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));

            if let Some(cached) = self.summaries.lock().await.get(session_id).cloned() {
                if cached.mtime_nanos == mtime_nanos && cached.size == size {
                    present.insert(session_id.to_string());
                    out.push(cached.summary);
                    continue;
                }
            }

            present.insert(session_id.to_string());
            match self.read(session_id).await {
                Ok(events) => {
                    let Some(created) = events.iter().find_map(|e| match e {
                        SessionEvent::SessionCreated {
                            title,
                            space_id,
                            bot_id,
                            kind,
                            member_bot_ids,
                            lead_bot_id,
                            ..
                        } => Some((
                            title.clone(),
                            space_id.clone(),
                            bot_id.clone(),
                            *kind,
                            member_bot_ids.clone(),
                            lead_bot_id.clone(),
                        )),
                        _ => None,
                    }) else {
                        continue;
                    };

                    let mut title = created.0;
                    let mut archived = false;
                    let mut message_count = 0usize;
                    for ev in &events {
                        match ev {
                            SessionEvent::SessionRenamed { title: t, .. } => title = t.clone(),
                            SessionEvent::SessionArchived { archived: a, .. } => archived = *a,
                            SessionEvent::UserMessage { .. }
                            | SessionEvent::AssistantMessage { .. } => message_count += 1,
                            _ => {}
                        }
                    }

                    let waiting = pending_gates_in(&events).len() + pending_questions_in(&events).len();
                    let last_turn = bad_ending(&events);
                    let summary = SessionSummary {
                        id: session_id.to_string(),
                        title,
                        space_id: created.1,
                        bot_id: created.2,
                        kind: created.3,
                        member_bot_ids: created.4,
                        lead_bot_id: created.5,
                        message_count,
                        updated_at,
                        archived,
                        running: false,
                        waiting,
                        last_turn,
                        problem: None,
                    };
                    self.summaries.lock().await.insert(
                        session_id.to_string(),
                        CachedSummary {
                            mtime_nanos,
                            size,
                            summary: summary.clone(),
                        },
                    );
                    out.push(summary);
                }
                Err(problem) => {
                    out.push(SessionSummary {
                        id: session_id.to_string(),
                        title: "Damaged conversation".to_string(),
                        space_id: None,
                        bot_id: None,
                        kind: None,
                        member_bot_ids: None,
                        lead_bot_id: None,
                        message_count: 0,
                        updated_at,
                        archived: false,
                        running: false,
                        waiting: 0,
                        last_turn: None,
                        problem: Some(problem),
                    });
                }
            }
        }

        self.summaries
            .lock()
            .await
            .retain(|id, _| present.contains(id));

        out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        out
    }

    pub async fn search(&self, query: &str, limit: usize) -> Vec<SessionSearchHit> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        let max_hits = limit.clamp(1, 50);
        let list = self.list().await;
        let mut hits = Vec::new();

        for summary in list {
            if hits.len() >= max_hits {
                break;
            }
            if summary.archived
                || summary.kind == Some(SessionKind::Delegation)
                || summary.problem.is_some()
            {
                continue;
            }
            if summary.title.to_lowercase().contains(&needle) {
                hits.push(SessionSearchHit {
                    session_id: summary.id,
                    title: summary.title.clone(),
                    space_id: summary.space_id,
                    bot_id: summary.bot_id,
                    snippet: summary.title,
                    at: summary.updated_at,
                });
                continue;
            }
            if let Ok(events) = self.read(&summary.id).await {
                for ev in events.iter().rev() {
                    let (text, at) = match ev {
                        SessionEvent::UserMessage { text, at, .. }
                        | SessionEvent::AssistantMessage { text, at, .. } => (text, at),
                        _ => continue,
                    };
                    let lower = text.to_lowercase();
                    if let Some(byte_idx) = lower.find(&needle) {
                        let start = floor_char_boundary(text, byte_idx.saturating_sub(40));
                        let end = ceil_char_boundary(
                            text,
                            (byte_idx + needle.len() + 80).min(text.len()),
                        );
                        let prefix = if start > 0 { "…" } else { "" };
                        let suffix = if end < text.len() { "…" } else { "" };
                        let slice = text[start..end]
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ");
                        hits.push(SessionSearchHit {
                            session_id: summary.id,
                            title: summary.title,
                            space_id: summary.space_id,
                            bot_id: summary.bot_id,
                            snippet: format!("{prefix}{slice}{suffix}"),
                            at: at.clone(),
                        });
                        break;
                    }
                }
            }
        }
        hits
    }
}

fn bad_ending(events: &[SessionEvent]) -> Option<String> {
    for ev in events.iter().rev() {
        match ev {
            SessionEvent::TurnFailed { .. } => return Some("failed".to_string()),
            SessionEvent::TurnAborted { .. } => return Some("aborted".to_string()),
            SessionEvent::TurnCompleted { .. } => return None,
            _ => {}
        }
    }
    None
}

fn floor_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn ceil_char_boundary(s: &str, idx: usize) -> usize {
    let mut i = idx.min(s.len());
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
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
    async fn rejects_uuid_path_traversal() {
        let dir = TempDir::new("moss_sess_trav");
        let store = FileSessionStore::new(dir.0.clone());
        assert!(store.read("../../etc/passwd").await.is_err());
        assert!(store.file_path("not-a-uuid").is_err());
        let valid = uuid::Uuid::new_v4().to_string();
        assert!(store.file_path(&valid).is_ok());
    }

    #[tokio::test]
    async fn reports_truncated_final_line_and_lists_damaged_session() {
        let dir = TempDir::new("moss_sess_trunc");
        let store = FileSessionStore::new(dir.0.clone());
        let sid = uuid::Uuid::new_v4().to_string();
        let created = serde_json::to_string(&SessionEvent::SessionCreated {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: sid.clone(),
            at: "2026-12-25T00:00:00.000Z".to_string(),
            title: "Broken".to_string(),
            space_id: None,
            bot_id: None,
            kind: None,
            member_bot_ids: None,
            lead_bot_id: None,
            parent_session_id: None,
            parent_call_id: None,
        })
        .unwrap();
        let body = format!("{created}\n{{\"type\":\"user.message\",\"text\":\"cut off");
        fs::write(dir.0.join(format!("{sid}.jsonl")), body)
            .await
            .unwrap();

        let err = store.read(&sid).await.unwrap_err();
        assert!(err.contains("line 2"), "{err}");

        let list = store.list().await;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, sid);
        assert!(list[0].problem.is_some(), "damaged session must still be listed");
    }

    #[tokio::test]
    async fn archive_and_unarchive_roundtrip() {
        let dir = TempDir::new("moss_sess_arch");
        let store = FileSessionStore::new(dir.0.clone());
        let sid = uuid::Uuid::new_v4().to_string();
        store
            .append(
                &sid,
                &[SessionEvent::SessionCreated {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: sid.clone(),
                    at: "2026-12-25T00:00:00.000Z".to_string(),
                    title: "Chat".to_string(),
                    space_id: None,
                    bot_id: None,
                    kind: None,
                    member_bot_ids: None,
                    lead_bot_id: None,
                    parent_session_id: None,
                    parent_call_id: None,
                }],
            )
            .await
            .unwrap();
        store.archive(&sid, true).await.unwrap();
        assert!(store.list().await[0].archived);
        store.archive(&sid, false).await.unwrap();
        assert!(!store.list().await[0].archived);
    }
}
