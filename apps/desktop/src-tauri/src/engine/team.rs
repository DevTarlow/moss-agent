use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock, Weak};

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::fs;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::engine::turn::{SessionMeta, StartTurnInput, TurnEngine};
use crate::protocol::{
    pending_gates_in, pending_questions_in, turn_mode_of, AgentUiEvent, BotProfile, HandoffStatus,
    RoomInfo, SessionEvent, SessionKind, TurnMode,
};
use crate::store::bots::{is_bot_id, BotStore};
use crate::store::memory::MemoryStore;
use crate::store::sessions::{is_session_id, FileSessionStore};

pub const MAX_DELEGATION_DEPTH: usize = 2;
pub const MAX_ROOM_HOPS: usize = 4;
const MAX_INBOX_NOTES: usize = 10;
const MAX_NOTE_CHARS: usize = 400;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotNote {
    pub from_bot_id: String,
    pub from_name: String,
    pub note: String,
    pub at: String,
}

pub struct BotInboxStore {
    root: PathBuf,
}

impl BotInboxStore {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn path_for(&self, bot_id: &str) -> Result<PathBuf, String> {
        if !is_bot_id(bot_id) {
            return Err(format!("Invalid bot id \"{bot_id}\" for inbox."));
        }
        Ok(self.root.join(format!("{bot_id}.inbox.json")))
    }

    pub async fn leave_note(&self, to_bot_id: &str, entry: BotNote) -> Result<(), String> {
        let mut existing = self.peek(to_bot_id).await;
        let clean = BotNote {
            from_bot_id: entry.from_bot_id,
            from_name: entry.from_name.chars().take(48).collect(),
            note: entry.note.trim().chars().take(MAX_NOTE_CHARS).collect(),
            at: entry.at,
        };
        existing.push(clean);
        if existing.len() > MAX_INBOX_NOTES {
            let start = existing.len() - MAX_INBOX_NOTES;
            existing = existing[start..].to_vec();
        }
        fs::create_dir_all(&self.root)
            .await
            .map_err(|e| e.to_string())?;
        let json = serde_json::to_string_pretty(&existing).map_err(|e| e.to_string())?;
        fs::write(self.path_for(to_bot_id)?, format!("{json}\n"))
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn peek(&self, bot_id: &str) -> Vec<BotNote> {
        let Ok(path) = self.path_for(bot_id) else {
            return Vec::new();
        };
        let Ok(raw) = fs::read_to_string(path).await else {
            return Vec::new();
        };
        serde_json::from_str::<Vec<BotNote>>(&raw).unwrap_or_default()
    }

    pub async fn drain(&self, bot_id: &str) -> Vec<BotNote> {
        let notes = self.peek(bot_id).await;
        if notes.is_empty() {
            return Vec::new();
        }
        if let Ok(path) = self.path_for(bot_id) {
            let _ = fs::create_dir_all(&self.root).await;
            let _ = fs::write(path, "[]\n").await;
        }
        notes
    }
}

pub fn mentions_in(text: &str, members: &[BotProfile]) -> Vec<BotProfile> {
    let mut hits: Vec<(usize, BotProfile)> = Vec::new();
    for bot in members {
        let patterns: Vec<String> = [&bot.id, &bot.name]
            .into_iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(regex::escape)
            .collect();
        if patterns.is_empty() {
            continue;
        }
        let pat = format!(r"(?iu)@(?:{})(?![a-z0-9_-])", patterns.join("|"));
        if let Ok(re) = Regex::new(&pat) {
            if let Some(m) = re.find(text) {
                hits.push((m.start(), bot.clone()));
            }
        }
    }
    hits.sort_by_key(|(idx, _)| *idx);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (_, bot) in hits {
        if seen.insert(bot.id.clone()) {
            out.push(bot);
        }
    }
    out
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomInput {
    pub name: String,
    pub space_id: Option<String>,
    pub member_bot_ids: Vec<String>,
    pub lead_bot_id: Option<String>,
}

pub struct DelegationInput {
    pub from_bot_id: String,
    pub to_bot_id: String,
    pub task: String,
    pub context: Option<String>,
    pub parent_session_id: String,
    pub parent_call_id: String,
    pub space_id: Option<String>,
    pub cancel: CancellationToken,
}

pub struct DelegationResult {
    pub ok: bool,
    pub reply: String,
}

pub struct TeamOrchestrator {
    store: Arc<FileSessionStore>,
    bots: Arc<BotStore>,
    rooms_root: PathBuf,
    pub inbox: BotInboxStore,
    engine: OnceLock<Weak<TurnEngine>>,
    active_chains: Mutex<HashMap<String, Vec<String>>>,
    emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync>,
}

impl TeamOrchestrator {
    pub fn new(
        store: Arc<FileSessionStore>,
        bots: Arc<BotStore>,
        rooms_root: PathBuf,
        bots_root: PathBuf,
        emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync>,
    ) -> Self {
        Self {
            store,
            bots,
            rooms_root,
            inbox: BotInboxStore::new(bots_root),
            engine: OnceLock::new(),
            active_chains: Mutex::new(HashMap::new()),
            emit,
        }
    }

    pub fn attach_engine(&self, engine: Weak<TurnEngine>) {
        let _ = self.engine.set(engine);
    }

    fn engine(&self) -> Result<Arc<TurnEngine>, String> {
        self.engine
            .get()
            .and_then(|w| w.upgrade())
            .ok_or_else(|| "Turn engine not initialized.".to_string())
    }

    pub fn room_memory_for(&self, session_id: &str) -> Result<MemoryStore, String> {
        if !is_session_id(session_id) {
            return Err(format!("\"{session_id}\" is not a conversation id."));
        }
        Ok(MemoryStore::new(self.rooms_root.join(session_id)))
    }

    pub async fn create_room(&self, input: CreateRoomInput) -> Result<RoomInfo, String> {
        let title = input.name.trim().to_string();
        if title.is_empty() {
            return Err("A Team Room needs a name.".to_string());
        }
        let all_bots = self.bots.list().await;
        let valid_ids: HashSet<String> = all_bots.iter().map(|b| b.id.clone()).collect();
        let mut seen = HashSet::new();
        let mut members = Vec::new();
        for id in input.member_bot_ids {
            if valid_ids.contains(&id) && seen.insert(id.clone()) {
                members.push(id);
            }
        }
        if members.len() < 2 {
            return Err("A Team Room needs at least two bots.".to_string());
        }
        let lead_bot_id = input
            .lead_bot_id
            .filter(|id| members.contains(id))
            .unwrap_or_else(|| members[0].clone());

        let session_id = uuid::Uuid::new_v4().to_string();
        let short_title: String = title.chars().take(80).collect();
        self.store
            .append(
                &session_id,
                &[SessionEvent::SessionCreated {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.clone(),
                    at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    title: short_title.clone(),
                    space_id: input.space_id.clone(),
                    bot_id: Some(lead_bot_id.clone()),
                    kind: Some(SessionKind::Room),
                    member_bot_ids: Some(members.clone()),
                    lead_bot_id: Some(lead_bot_id.clone()),
                    parent_session_id: None,
                    parent_call_id: None,
                }],
            )
            .await?;

        (self.emit)(AgentUiEvent::SessionChanged {
            session_id: session_id.clone(),
        });

        Ok(RoomInfo {
            session_id,
            title: short_title,
            space_id: input.space_id,
            member_bot_ids: members,
            lead_bot_id,
        })
    }

    pub async fn send_room_message(
        &self,
        session_id: &str,
        text: &str,
        mode: TurnMode,
    ) -> Result<(String, usize), String> {
        let engine = self.engine()?;
        let events = self.store.read(session_id).await?;
        let created = events.iter().find_map(|e| match e {
            SessionEvent::SessionCreated {
                kind,
                member_bot_ids,
                lead_bot_id,
                space_id,
                ..
            } => Some((*kind, member_bot_ids.clone(), lead_bot_id.clone(), space_id.clone())),
            _ => None,
        });
        let Some((Some(SessionKind::Room), Some(member_ids), lead_bot_id, space_id)) = created else {
            return Err("That conversation is not a Team Room.".to_string());
        };
        let all_bots = self.bots.list().await;
        let members: Vec<BotProfile> = member_ids
            .iter()
            .filter_map(|id| all_bots.iter().find(|b| &b.id == id).cloned())
            .collect();
        if members.is_empty() {
            return Err("This Team Room has no available bots.".to_string());
        }
        let lead = lead_bot_id
            .as_deref()
            .and_then(|lid| members.iter().find(|b| b.id == lid))
            .unwrap_or(&members[0])
            .clone();

        let explicit = mentions_in(text, &members);
        let mut queue: Vec<BotProfile> = if explicit.is_empty() { vec![lead] } else { explicit };
        let mut spoken_count: HashMap<String, usize> = HashMap::new();
        let mut turns_run = 0usize;

        while !queue.is_empty() && turns_run < MAX_ROOM_HOPS {
            let bot = queue.remove(0);
            let already = *spoken_count.get(&bot.id).unwrap_or(&0);
            if already >= 2 {
                continue;
            }
            spoken_count.insert(bot.id.clone(), already + 1);
            let is_first = turns_run == 0;

            engine
                .start(StartTurnInput {
                    session_id: Some(session_id.to_string()),
                    text: if is_first {
                        text.to_string()
                    } else {
                        format!("Teammate turn for {}", bot.name)
                    },
                    space_id: space_id.clone(),
                    bot_id: Some(bot.id.clone()),
                    agent_name: Some(bot.name.clone()),
                    session_meta: None,
                    skip_user_message: !is_first,
                    mode: Some(mode),
                })
                .await?;
            turns_run += 1;
            (self.emit)(AgentUiEvent::SessionChanged {
                session_id: session_id.to_string(),
            });

            let after = self.store.read(session_id).await?;
            if !pending_gates_in(&after).is_empty() || !pending_questions_in(&after).is_empty() {
                break;
            }
            if matches!(
                after.last(),
                Some(SessionEvent::TurnFailed { .. } | SessionEvent::TurnAborted { .. })
            ) {
                break;
            }

            if let Some((msg_bot_id, msg_text)) = latest_assistant_message(&after) {
                if msg_bot_id.as_deref() == Some(bot.id.as_str()) {
                    for candidate in mentions_in(&msg_text, &members) {
                        if candidate.id != bot.id
                            && !queue.iter().any(|q| q.id == candidate.id)
                            && *spoken_count.get(&candidate.id).unwrap_or(&0) < 1
                        {
                            queue.push(candidate);
                        }
                    }
                }
            }
        }

        Ok((session_id.to_string(), turns_run))
    }

    pub async fn delegate_work(&self, input: DelegationInput) -> DelegationResult {
        if input.from_bot_id == input.to_bot_id {
            return DelegationResult {
                ok: false,
                reply: "A bot cannot delegate work to itself. Do the task directly or pick another specialist.".to_string(),
            };
        }

        let parent_chain = {
            let map = self.active_chains.lock().await;
            map.get(&input.parent_session_id)
                .cloned()
                .unwrap_or_else(|| vec![input.from_bot_id.clone()])
        };
        if parent_chain.contains(&input.to_bot_id) {
            let mut cycle = parent_chain.clone();
            cycle.push(input.to_bot_id.clone());
            return DelegationResult {
                ok: false,
                reply: format!(
                    "Delegation cycle refused ({}). Complete this step directly.",
                    cycle.join(" → ")
                ),
            };
        }
        if parent_chain.len() > MAX_DELEGATION_DEPTH {
            return DelegationResult {
                ok: false,
                reply: format!(
                    "Delegation depth limit ({MAX_DELEGATION_DEPTH}) reached. Finish the work directly instead of delegating further."
                ),
            };
        }

        let Some(target) = self.bots.get(&input.to_bot_id).await else {
            return DelegationResult {
                ok: false,
                reply: format!("There is no specialist bot with id \"{}\".", input.to_bot_id),
            };
        };
        let from_bot = self.bots.get(&input.from_bot_id).await;
        let from_name = from_bot
            .as_ref()
            .map(|b| b.name.as_str())
            .unwrap_or(&input.from_bot_id);

        let Ok(engine) = self.engine() else {
            return DelegationResult {
                ok: false,
                reply: "Turn engine not initialized.".to_string(),
            };
        };

        let child_session_id = uuid::Uuid::new_v4().to_string();
        let mut next_chain = parent_chain;
        next_chain.push(target.id.clone());
        self.active_chains
            .lock()
            .await
            .insert(child_session_id.clone(), next_chain);

        let child_abort_tok = input.cancel.clone();
        let eng_abort = engine.clone();
        let cid_abort = child_session_id.clone();
        let abort_watcher = tokio::spawn(async move {
            child_abort_tok.cancelled().await;
            eng_abort.abort(&cid_abort).await;
        });

        let mut prompt_lines = vec![
            format!("Delegated task from {from_name}:"),
            input.task.trim().to_string(),
        ];
        if let Some(ref extra) = input.context {
            if !extra.trim().is_empty() {
                prompt_lines.push(String::new());
                prompt_lines.push("Additional context:".to_string());
                prompt_lines.push(extra.trim().to_string());
            }
        }
        prompt_lines.push(String::new());
        prompt_lines.push("Return a clear, concise result so your teammate can continue.".to_string());

        let task_short: String = input.task.chars().take(40).collect();
        /*
         * Plan mode has to survive the hop. The child is a conversation of its own, so its
         * log says nothing about the mode the person chose in the parent, and a turn that
         * was forbidden every writing tool could have one of its specialists write the file
         * instead — the person reading the plan would never see it. The parent's own log is
         * the answer, because the mode is stored there per turn; the child inherits Plan and
         * nothing else, since a delegation is never the person's own turn.
         */
        let child_mode = match self.store.read(&input.parent_session_id).await {
            Ok(parent_events) if turn_mode_of(&parent_events) == TurnMode::Plan => TurnMode::Plan,
            _ => TurnMode::Normal,
        };
        let res = engine
            .start(StartTurnInput {
                session_id: Some(child_session_id.clone()),
                text: prompt_lines.join("\n"),
                space_id: input.space_id.clone(),
                bot_id: Some(target.id.clone()),
                agent_name: Some(target.name.clone()),
                session_meta: Some(SessionMeta {
                    title: Some(format!("{from_name} → {}: {task_short}", target.name)),
                    kind: Some(SessionKind::Delegation),
                    member_bot_ids: None,
                    lead_bot_id: None,
                    parent_session_id: Some(input.parent_session_id.clone()),
                    parent_call_id: Some(input.parent_call_id.clone()),
                }),
                skip_user_message: false,
                mode: Some(child_mode),
            })
            .await;

        abort_watcher.abort();
        self.active_chains.lock().await.remove(&child_session_id);

        if let Err(err) = res {
            return DelegationResult {
                ok: false,
                reply: format!("Delegation to {} failed: {err}", target.name),
            };
        }

        (self.emit)(AgentUiEvent::SessionChanged {
            session_id: child_session_id.clone(),
        });

        let child_events = self.store.read(&child_session_id).await.unwrap_or_default();
        if !pending_gates_in(&child_events).is_empty()
            || !pending_questions_in(&child_events).is_empty()
        {
            let note = format!(
                "{} paused for user approval or input in delegation session {child_session_id}. Tell the person to open the delegated task card to approve or answer it.",
                target.name
            );
            self.record_handoff(&input, &target, &child_session_id, HandoffStatus::Waiting, &note)
                .await;
            return DelegationResult {
                ok: true,
                reply: note,
            };
        }

        match child_events.last() {
            Some(SessionEvent::TurnFailed { message, .. }) => {
                let msg = format!("{} failed: {message}", target.name);
                self.record_handoff(&input, &target, &child_session_id, HandoffStatus::Failed, &msg)
                    .await;
                return DelegationResult { ok: false, reply: msg };
            }
            Some(SessionEvent::TurnAborted { .. }) => {
                let msg = format!("{}'s delegated turn was stopped.", target.name);
                self.record_handoff(&input, &target, &child_session_id, HandoffStatus::Failed, &msg)
                    .await;
                return DelegationResult { ok: false, reply: msg };
            }
            _ => {}
        }

        let reply = latest_assistant_message(&child_events)
            .map(|(_, t)| t)
            .unwrap_or_else(|| format!("{} finished without a written summary.", target.name));
        let short_reply: String = reply.chars().take(240).collect();
        self.record_handoff(
            &input,
            &target,
            &child_session_id,
            HandoffStatus::Completed,
            &short_reply,
        )
        .await;
        DelegationResult { ok: true, reply }
    }

    async fn record_handoff(
        &self,
        input: &DelegationInput,
        target: &BotProfile,
        child_session_id: &str,
        status: HandoffStatus,
        summary: &str,
    ) {
        let parent_events = self.store.read(&input.parent_session_id).await.unwrap_or_default();
        let turn_id = parent_events
            .iter()
            .rev()
            .find_map(|e| match e {
                SessionEvent::TurnStarted { turn_id, .. } => Some(turn_id.clone()),
                _ => None,
            })
            .unwrap_or_else(|| "delegation".to_string());
        let _ = self
            .store
            .append(
                &input.parent_session_id,
                &[SessionEvent::BotHandoff {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: input.parent_session_id.clone(),
                    turn_id,
                    at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    call_id: input.parent_call_id.clone(),
                    from_bot_id: input.from_bot_id.clone(),
                    to_bot_id: target.id.clone(),
                    to_bot_name: target.name.clone(),
                    child_session_id: child_session_id.to_string(),
                    task: input.task.chars().take(200).collect(),
                    status,
                    summary: Some(summary.chars().take(300).collect()),
                }],
            )
            .await;
        (self.emit)(AgentUiEvent::SessionChanged {
            session_id: input.parent_session_id.clone(),
        });
    }
}

fn latest_assistant_message(events: &[SessionEvent]) -> Option<(Option<String>, String)> {
    for ev in events.iter().rev() {
        if let SessionEvent::AssistantMessage { bot_id, text, .. } = ev {
            return Some((bot_id.clone(), text.clone()));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_memory_for_rejects_traversal_and_invalid_ids() {
        let dir = std::env::temp_dir().join(format!("moss-team-test-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(FileSessionStore::new(dir.join("sessions")));
        let bots = Arc::new(BotStore::new(dir.join("bots")));
        let team = TeamOrchestrator::new(
            store,
            bots,
            dir.join("rooms"),
            dir.join("bots"),
            Arc::new(|_| {}),
        );

        assert!(team.room_memory_for("../../../etc").is_err());
        assert!(team.room_memory_for("not-a-uuid").is_err());
        assert!(team.room_memory_for("").is_err());
        let valid = uuid::Uuid::new_v4().to_string();
        assert!(team.room_memory_for(&valid).is_ok());
    }
}
