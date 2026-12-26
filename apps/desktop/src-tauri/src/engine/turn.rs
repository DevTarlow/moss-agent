use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use chrono::Utc;
use regex::Regex;
use serde_json::Value;
use tokio::fs;
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;

use crate::engine::compact::{
    active_events, estimate_tokens, measure_context_over, render_for_summary, reserve_for,
    summarise, summary_of, FALLBACK_WINDOW,
};
use crate::engine::instruction::{compose_instruction, PromptContext, PromptToolInfo};
use crate::engine::scripted::{resume_scripted, run_scripted, DriverEvent};
use crate::engine::space_notes::read_space_notes;
use crate::engine::team::TeamOrchestrator;
use crate::model::client::{chat_stream, ChatChunk, ChatMessage, ChatRequest, OpenAiTool, OpenAiToolFn};
use crate::model::messages::{messages_from, trim_tool_outputs_for_budget};
use crate::model::probe::ProbeCache;
use crate::model::profiles::sampling_for;
use crate::model::scheduler::EndpointScheduler;
use crate::plugins::PluginHost;
use crate::protocol::{
    bot_of, decisions_in, interrupted_turn_in, newest_turn_id, pending_gates_in,
    pending_questions_in, round_decided, space_of, turn_mode_of, unanswered_calls_in,
    AgentUiEvent, PermissionPreset, Sampling, SessionEvent, SessionKind, SessionTranscript,
    Settings, TurnMode, TurnOutcome,
};
use crate::store::bots::BotStore;
use crate::store::checkpoints::{checkpoint_paths_for, CheckpointStore};
use crate::store::memory::MemoryStore;
use crate::store::secrets::SecretVault;
use crate::store::sessions::FileSessionStore;
use crate::store::settings::{endpoint_in, workspace_in, SettingsStore, BUDGET_MAX_STEPS};
use crate::tools::contract::{
    evaluate_policy, filter_tools_for_policy, is_mutating_tool, PermissionDecision, ToolContext,
    ToolDefinition, ToolOutcome,
};
use crate::tools::core_tools::{all_core_tools, ASK_USER_TOOL_NAME};
use crate::tools::gate::describe_gate;

pub const AGENT_NAME: &str = "Moss";
const DEFAULT_MAX_STEPS: u64 = 12;
const DEFAULT_MAX_TOOL_CALLS: u64 = 16;
const DEFAULT_TIMEOUT_MS: u64 = 5 * 60_000;
const PROMISE_CAP_CHARS: usize = 240;

const DECLINED_MSG: &str = "The person declined this call. Do not achieve the same change with another tool. Stop and say what you had done so far.";

/// How many times one tool may fail in a turn before it is taken away.
///
/// A small model does not change its approach after a failure; it changes its wording and
/// tries the same thing again. On 2026-12-16 that was eight `web_search` calls on an engine
/// that was refusing every one of them, and the turn died on its step budget with nothing
/// answered. Three is the count the contract already asks for — the exact-call loop breaker
/// refuses on the third — and the fourth call is the first that cannot be a new attempt.
const STUCK_TOOL_FAILURES: usize = 3;
const FALLBACK_SYSTEM: &str = "You are Moss, a desktop assistant. Answer in the language the person wrote to you in, and keep to it. Be brief and concrete.";

#[derive(Debug, Clone, Copy)]
pub struct Budgets {
    pub max_steps: u64,
    pub max_tool_calls: u64,
    pub timeout_ms: u64,
}

pub fn budgets_from(doc: &Settings) -> Budgets {
    Budgets {
        max_steps: doc
            .budgets
            .as_ref()
            .and_then(|b| b.max_steps)
            .unwrap_or(DEFAULT_MAX_STEPS),
        max_tool_calls: doc
            .budgets
            .as_ref()
            .and_then(|b| b.max_tool_calls)
            .unwrap_or(DEFAULT_MAX_TOOL_CALLS),
        timeout_ms: doc
            .budgets
            .as_ref()
            .and_then(|b| b.timeout_ms)
            .unwrap_or(DEFAULT_TIMEOUT_MS),
    }
}

pub fn looks_like_a_promise(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().count() > PROMISE_CAP_CHARS || trimmed.contains('?') {
        return false;
    }
    static KNOW_RE: OnceLock<Regex> = OnceLock::new();
    static ANN_RE: OnceLock<Regex> = OnceLock::new();
    let know_re = KNOW_RE.get_or_init(|| Regex::new(r"(?iu)^let\s+me\s+know\b").unwrap());
    let ann_re = ANN_RE.get_or_init(|| {
        Regex::new(r"(?iu)^(?:let\s+me|let's|i'll|i\s+will|i'm\s+going\s+to|first,?\s+let\s+me|now,?\s+let\s+me)\b").unwrap()
    });
    let starts_with_promise = |s: &str| {
        let s = s.trim();
        !know_re.is_match(s) && ann_re.is_match(s)
    };
    if starts_with_promise(trimmed) {
        return true;
    }
    // Also catch a short status line followed by a trailing promise sentence, e.g.
    // "I already changed timeout to 60. Let me revert it back to 30."
    if let Some(last) = trimmed.rsplit(['.', '!', '\n']).find(|s| !s.trim().is_empty()) {
        return starts_with_promise(last);
    }
    false
}

pub fn continuation_for(promised: &str) -> String {
    let cut: String = promised.chars().take(PROMISE_CAP_CHARS).collect();
    format!(
        "Your last reply was: \"{cut}\"\n\nYou announced that and then stopped without calling a tool, so the turn ended with a promise instead of an answer. Make the call now if it is still needed, or answer the question with what you already have."
    )
}

pub fn parse_tool_arguments(raw: &str) -> Result<HashMap<String, Value>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(HashMap::new());
    }
    let try_parse = |text: &str| -> Result<HashMap<String, Value>, String> {
        let val: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let Value::Object(map) = val else {
            return Err("expected a JSON object".to_string());
        };
        Ok(map.into_iter().collect())
    };
    if let Ok(res) = try_parse(trimmed) {
        return Ok(res);
    }
    static COMMA_RE: OnceLock<Regex> = OnceLock::new();
    let re = COMMA_RE.get_or_init(|| Regex::new(r",(\s*[}\]])").unwrap());
    let repaired = re.replace_all(trimmed, "$1");
    if repaired != trimmed {
        if let Ok(res) = try_parse(&repaired) {
            return Ok(res);
        }
    }
    try_parse(trimmed)
}

fn canonicalize_value(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), canonicalize_value(v));
            }
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_value).collect()),
        other => other.clone(),
    }
}

/// Whether automatic first-person memory capture is allowed for the offered tools
/// (Invariant 18: a bot without `update_memory` captures nothing).
pub fn should_capture_personal(offered_tool_names: &[&str]) -> bool {
    offered_tool_names.contains(&"update_memory")
}

/// Canonical JSON key for a tool call so differing JSON key insertion orders still trip
/// the loop breaker (Invariant 21).
pub fn canonical_tool_key(tool: &str, args: &HashMap<String, Value>) -> String {
    let mut sorted: BTreeMap<&String, Value> = BTreeMap::new();
    for (k, v) in args {
        sorted.insert(k, canonicalize_value(v));
    }
    format!(
        "{tool}:{}",
        serde_json::to_string(&sorted).unwrap_or_default()
    )
}

fn title_for(text: &str) -> String {
    let line = text.split('\n').next().unwrap_or("").trim();
    if line.is_empty() {
        return "New conversation".to_string();
    }
    if line.chars().count() > 60 {
        let head: String = line.chars().take(57).collect();
        format!("{head}…")
    } else {
        line.to_string()
    }
}

pub struct SessionMeta {
    pub title: Option<String>,
    pub kind: Option<SessionKind>,
    pub member_bot_ids: Option<Vec<String>>,
    pub lead_bot_id: Option<String>,
    pub parent_session_id: Option<String>,
    pub parent_call_id: Option<String>,
}

pub struct StartTurnInput {
    pub session_id: Option<String>,
    pub text: String,
    pub space_id: Option<String>,
    pub bot_id: Option<String>,
    pub agent_name: Option<String>,
    pub session_meta: Option<SessionMeta>,
    pub skip_user_message: bool,
    pub mode: Option<TurnMode>,
}

struct ActiveTurn {
    cancel: CancellationToken,
    steer_queue: Arc<Mutex<Vec<String>>>,
}

struct DriveParams {
    session_id: String,
    turn_id: String,
    is_resume: bool,
    agent_name: String,
    bot_id: Option<String>,
    turn_mode: Option<TurnMode>,
    history: Vec<SessionEvent>,
    decisions: Vec<(String, bool)>,
    question_answers: Vec<(String, String)>,
    initial_text: String,
}

struct TurnState {
    budgets: Budgets,
    turn_id: String,
    /// The person's Stop, and the turn's deadline. Only those two cancel it.
    cancel: CancellationToken,
    /**
     * Ends the model invocation without meaning the turn was stopped.
     *
     * A budget is spent by the driver, and halting its work is not the person stopping the
     * turn: the answer a turn still owes when it runs out of steps is asked for afterwards,
     * over a request this token has not cancelled. One token for both put that answer out
     * of reach, because the turn looked stopped to the only code that could ask for it.
     */
    driver_cancel: CancellationToken,
    timed_out: Arc<AtomicBool>,
    started_at: Instant,
    steps: u64,
    tool_calls: u64,
    tool_errors: u64,
    charged: HashSet<String>,
    calls: HashMap<String, String>,
    gates: HashSet<String>,
    questions: HashSet<String>,
    agent_name: String,
    bot_id: Option<String>,
    visible_text: bool,
    last_said: Option<String>,
    called_since_said: bool,
    thought_started: Option<Instant>,
    thought_ms: Option<u64>,
    silent_reasoning: Option<String>,
    failure: Option<(String, Option<String>)>,
}

struct ResolvedConfig {
    url: String,
    model: Option<String>,
    api_key: Option<String>,
    context_tokens: Option<u64>,
    sampling: Option<Sampling>,
    max_concurrent: Option<usize>,
}

pub struct TurnEngine {
    pub store: Arc<FileSessionStore>,
    pub settings: Arc<SettingsStore>,
    pub memory: Arc<MemoryStore>,
    pub bots: Arc<BotStore>,
    pub checkpoints: Arc<CheckpointStore>,
    pub secrets: Arc<SecretVault>,
    pub probe_cache: Arc<ProbeCache>,
    pub scheduler: Arc<EndpointScheduler>,
    pub plugins: Arc<PluginHost>,
    pub team: Arc<TeamOrchestrator>,
    pub scripted: bool,
    emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync>,
    active: Mutex<HashMap<String, Arc<ActiveTurn>>>,
    starting: Mutex<HashSet<String>>,
    pending_steers: Mutex<HashMap<String, Vec<String>>>,
}

impl TurnEngine {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        store: Arc<FileSessionStore>,
        settings: Arc<SettingsStore>,
        memory: Arc<MemoryStore>,
        bots: Arc<BotStore>,
        checkpoints: Arc<CheckpointStore>,
        secrets: Arc<SecretVault>,
        probe_cache: Arc<ProbeCache>,
        scheduler: Arc<EndpointScheduler>,
        plugins: Arc<PluginHost>,
        team: Arc<TeamOrchestrator>,
        scripted: bool,
        emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync>,
    ) -> Self {
        Self {
            store,
            settings,
            memory,
            bots,
            checkpoints,
            secrets,
            probe_cache,
            scheduler,
            plugins,
            team,
            scripted,
            emit,
            active: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashSet::new()),
            pending_steers: Mutex::new(HashMap::new()),
        }
    }

    pub async fn is_running(&self, session_id: &str) -> bool {
        self.active.lock().await.contains_key(session_id)
    }

    pub async fn is_busy(&self, session_id: &str) -> bool {
        self.active.lock().await.contains_key(session_id)
            || self.starting.lock().await.contains(session_id)
    }

    pub async fn clear_pending_steers(&self, session_id: &str) {
        self.pending_steers.lock().await.remove(session_id);
    }

    pub async fn can_capture_personal(
        &self,
        bot_id: Option<&str>,
        mode: TurnMode,
        space_id: Option<&str>,
    ) -> bool {
        let bot = self.bots.resolve_bot(bot_id).await;
        let current = self.settings.load().await;
        let root = match workspace_in(&current, space_id) {
            Some(r) => match fs::metadata(&r).await {
                Ok(m) if m.is_dir() => Some(r),
                _ => None,
            },
            None => None,
        };
        let offered = Self::offered_tools(
            root.as_deref(),
            mode,
            bot.permission_preset,
            &self.plugins,
            Some(bot.id.as_str()),
            Some(&bot.enabled_plugins),
        )
        .await;
        let names: Vec<&str> = offered.iter().map(|t| t.name.as_str()).collect();
        should_capture_personal(&names)
    }

    async fn reserve_starting(&self, session_id: &str) -> Result<(), String> {
        let active = self.active.lock().await;
        if active.contains_key(session_id) {
            return Err("A turn is already running in this conversation.".to_string());
        }
        let mut starting = self.starting.lock().await;
        if starting.contains(session_id) {
            return Err("A turn is already running in this conversation.".to_string());
        }
        starting.insert(session_id.to_string());
        drop(active);
        Ok(())
    }

    pub async fn abort(&self, session_id: &str) -> bool {
        let guard = self.active.lock().await;
        if let Some(turn) = guard.get(session_id) {
            turn.cancel.cancel();
            true
        } else {
            false
        }
    }

    pub async fn steer(&self, session_id: &str, text: &str) -> bool {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return false;
        }
        let turn = self.active.lock().await.get(session_id).cloned();
        let Some(active) = turn else {
            return false;
        };
        active.steer_queue.lock().await.push(trimmed.to_string());
        true
    }

    pub async fn transcript(&self, session_id: &str) -> Result<SessionTranscript, String> {
        let events = self.store.read(session_id).await?;
        let running = self.is_running(session_id).await;
        let pending_gates = pending_gates_in(&events);
        let pending_questions = pending_questions_in(&events);
        let interrupted = if !running && interrupted_turn_in(&events).is_some() {
            Some(true)
        } else {
            None
        };
        Ok(SessionTranscript {
            session_id: session_id.to_string(),
            events,
            pending_gates,
            pending_questions: Some(pending_questions),
            running,
            interrupted,
        })
    }

    pub async fn dismiss_interrupted(&self, session_id: &str) -> Result<SessionTranscript, String> {
        if self.is_busy(session_id).await {
            return Err("A turn is already running in this conversation.".to_string());
        }
        let events = self.store.read(session_id).await?;
        if interrupted_turn_in(&events).is_some() {
            self.close_abandoned(session_id, &events, true).await?;
        }
        self.transcript(session_id).await
    }

    pub async fn compact_if_needed(&self, session_id: &str) {
        if self.is_running(session_id).await {
            return;
        }
        let Ok(events) = self.store.read(session_id).await else {
            return;
        };
        let current = self.settings.load().await;
        let bot = self.bots.resolve_bot(bot_of(&events)).await;
        let ep = endpoint_in(&current, bot.endpoint_id.as_deref());
        let api_key = self.secrets.resolve(ep.auth_ref.as_deref());
        let Some(facts) = self
            .probe_cache
            .server_facts_for(&ep.url, ep.model.as_deref(), api_key.as_deref())
            .await
        else {
            return;
        };
        let win = facts.context_tokens.unwrap_or(FALLBACK_WINDOW);
        let cheap = estimate_tokens(&render_for_summary(&active_events(&events)));
        let half_window = win.saturating_sub(reserve_for(win)) / 2;
        if cheap < half_window {
            return;
        }
        let over = measure_context_over(
            &events,
            &ep.url,
            Some(win),
            api_key.as_deref(),
        )
        .await;
        if !over {
            return;
        }
        let model_name = ep.model.clone().or(facts.model);
        let sampling = sampling_for(model_name.as_deref(), current.sampling_mode.as_deref());
        let Some(made) = summarise(
            &events,
            &ep.url,
            model_name,
            api_key,
            sampling,
            CancellationToken::new(),
            Some((&self.scheduler, ep.max_concurrent)),
        )
        .await
        else {
            return;
        };
        let ev = SessionEvent::Summary {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            at: Self::now_iso(),
            text: made.text,
            covers_through: made.covers_through,
            replaced: Some(made.replaced),
        };
        if self.store.append(session_id, &[ev]).await.is_ok() {
            (self.emit)(AgentUiEvent::SessionChanged {
                session_id: session_id.to_string(),
            });
        }
    }

    pub async fn start(&self, input: StartTurnInput) -> Result<String, String> {
        let session_id = input
            .session_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        self.reserve_starting(&session_id).await?;

        let res = self.start_inner(&session_id, input).await;
        self.starting.lock().await.remove(&session_id);
        res
    }

    async fn start_inner(&self, session_id: &str, input: StartTurnInput) -> Result<String, String> {
        let existing_before = self.store.read(session_id).await?;
        self.close_abandoned(session_id, &existing_before, false)
            .await?;

        let existing = self.store.read(session_id).await?;
        let turn_id = uuid::Uuid::new_v4().to_string();
        let effective_bot_id = input
            .bot_id
            .clone()
            .or_else(|| bot_of(&existing).map(str::to_string));
        let effective_agent_name = input
            .agent_name
            .clone()
            .unwrap_or_else(|| AGENT_NAME.to_string());

        let mut opening = Vec::new();
        if !existing
            .iter()
            .any(|e| matches!(e, SessionEvent::SessionCreated { .. }))
        {
            let meta = input.session_meta;
            opening.push(SessionEvent::SessionCreated {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                title: meta
                    .as_ref()
                    .and_then(|m| m.title.clone())
                    .unwrap_or_else(|| title_for(&input.text)),
                space_id: input.space_id.clone(),
                bot_id: effective_bot_id.clone(),
                kind: meta.as_ref().and_then(|m| m.kind),
                member_bot_ids: meta.as_ref().and_then(|m| m.member_bot_ids.clone()),
                lead_bot_id: meta.as_ref().and_then(|m| m.lead_bot_id.clone()),
                parent_session_id: meta.as_ref().and_then(|m| m.parent_session_id.clone()),
                parent_call_id: meta.as_ref().and_then(|m| m.parent_call_id.clone()),
            });
        }
        if !input.skip_user_message {
            opening.push(SessionEvent::UserMessage {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: turn_id.clone(),
                text: input.text.clone(),
            });
        }
        opening.push(SessionEvent::TurnStarted {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            at: Self::now_iso(),
            turn_id: turn_id.clone(),
            agent_name: effective_agent_name.clone(),
            bot_id: effective_bot_id.clone(),
            mode: input.mode.filter(|m| *m != TurnMode::Normal),
        });
        self.append(session_id, &opening).await?;

        let mut history = existing;
        history.extend(opening);

        self.drive(DriveParams {
            session_id: session_id.to_string(),
            turn_id,
            is_resume: false,
            agent_name: effective_agent_name,
            bot_id: effective_bot_id,
            turn_mode: input.mode,
            history,
            decisions: Vec::new(),
            question_answers: Vec::new(),
            initial_text: input.text,
        })
        .await;

        Ok(session_id.to_string())
    }

    pub async fn approve(
        &self,
        session_id: &str,
        call_id: &str,
        confirmed: bool,
    ) -> Result<(), String> {
        self.reserve_starting(session_id).await?;
        let res = self.approve_inner(session_id, call_id, confirmed).await;
        self.starting.lock().await.remove(session_id);
        res
    }

    async fn approve_inner(
        &self,
        session_id: &str,
        call_id: &str,
        confirmed: bool,
    ) -> Result<(), String> {
        let before = self.store.read(session_id).await?;
        let turn_id = newest_turn_id(&before)
            .ok_or_else(|| format!("No approval is waiting for call {call_id}."))?
            .to_string();
        if !pending_gates_in(&before)
            .iter()
            .any(|g| g.call_id == call_id)
        {
            return Err(format!("No approval is waiting for call {call_id}."));
        }

        self.append(
            session_id,
            &[SessionEvent::ApprovalDecided {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: turn_id.clone(),
                call_id: call_id.to_string(),
                confirmed,
                synthetic: None,
            }],
        )
        .await?;

        let after = self.store.read(session_id).await?;
        if !round_decided(&after) {
            return Ok(());
        }
        let decisions = decisions_in(&after);
        let (agent_name, bot_id) = newest_started(&after);

        self.drive(DriveParams {
            session_id: session_id.to_string(),
            turn_id,
            is_resume: true,
            agent_name,
            bot_id,
            turn_mode: None,
            history: after,
            decisions,
            question_answers: Vec::new(),
            initial_text: String::new(),
        })
        .await;

        Ok(())
    }

    pub async fn answer_question(
        &self,
        session_id: &str,
        call_id: &str,
        answer: &str,
    ) -> Result<(), String> {
        self.reserve_starting(session_id).await?;
        let res = self.answer_question_inner(session_id, call_id, answer).await;
        self.starting.lock().await.remove(session_id);
        res
    }

    async fn answer_question_inner(
        &self,
        session_id: &str,
        call_id: &str,
        answer: &str,
    ) -> Result<(), String> {
        let before = self.store.read(session_id).await?;
        let turn_id = newest_turn_id(&before)
            .ok_or_else(|| format!("No approval is waiting for call {call_id}."))?
            .to_string();
        if !pending_questions_in(&before)
            .iter()
            .any(|q| q.call_id == call_id)
        {
            return Err(format!("No approval is waiting for call {call_id}."));
        }
        let trimmed = answer.trim().to_string();
        self.append(
            session_id,
            &[SessionEvent::QuestionAnswered {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: turn_id.clone(),
                call_id: call_id.to_string(),
                answer: trimmed.clone(),
                synthetic: None,
            }],
        )
        .await?;

        let after = self.store.read(session_id).await?;
        let (agent_name, bot_id) = newest_started(&after);

        self.drive(DriveParams {
            session_id: session_id.to_string(),
            turn_id,
            is_resume: true,
            agent_name,
            bot_id,
            turn_mode: None,
            history: after,
            decisions: Vec::new(),
            question_answers: vec![(call_id.to_string(), trimmed)],
            initial_text: String::new(),
        })
        .await;

        Ok(())
    }

    async fn drive(&self, params: DriveParams) {
        let current_settings = self.settings.load().await;
        let budgets = budgets_from(&current_settings);
        let cancel = CancellationToken::new();
        let timed_out = Arc::new(AtomicBool::new(false));
        let carried_steers = self
            .pending_steers
            .lock()
            .await
            .remove(&params.session_id)
            .unwrap_or_default();
        let steer_queue_arc = Arc::new(Mutex::new(carried_steers));
        let active_turn = Arc::new(ActiveTurn {
            cancel: cancel.clone(),
            steer_queue: steer_queue_arc.clone(),
        });

        self.active
            .lock()
            .await
            .insert(params.session_id.clone(), active_turn.clone());

        let timer_cancel = cancel.clone();
        let timer_flag = timed_out.clone();
        let timeout_ms = budgets.timeout_ms;
        let timer_handle = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
            timer_flag.store(true, Ordering::SeqCst);
            timer_cancel.cancel();
        });

        let mut state = TurnState {
            budgets,
            turn_id: params.turn_id.clone(),
            cancel: cancel.clone(),
            driver_cancel: cancel.child_token(),
            timed_out,
            started_at: Instant::now(),
            steps: 0,
            tool_calls: 0,
            tool_errors: 0,
            charged: HashSet::new(),
            calls: HashMap::new(),
            gates: HashSet::new(),
            questions: HashSet::new(),
            agent_name: params.agent_name.clone(),
            bot_id: params.bot_id.clone(),
            visible_text: false,
            last_said: None,
            called_since_said: false,
            thought_started: None,
            thought_ms: None,
            silent_reasoning: None,
            failure: None,
        };

        self.invoke(&params, &mut state, &steer_queue_arc).await;

        timer_handle.abort();
        self.active.lock().await.remove(&params.session_id);
        let leftover_steers: Vec<String> = {
            let mut q = steer_queue_arc.lock().await;
            std::mem::take(&mut *q)
        };
        if !leftover_steers.is_empty() {
            self.pending_steers
                .lock()
                .await
                .entry(params.session_id.clone())
                .or_default()
                .extend(leftover_steers);
        }
    }

    async fn invoke(&self, params: &DriveParams, state: &mut TurnState, steer_queue: &Arc<Mutex<Vec<String>>>) {
        let space_id = space_of(&params.history).map(str::to_string);
        let bot_id = params
            .bot_id
            .clone()
            .or_else(|| bot_of(&params.history).map(str::to_string));
        let turn_mode = params.turn_mode.unwrap_or_else(|| turn_mode_of(&params.history));
        let mut nudge: Option<String> = None;

        loop {
            let (tx, mut rx) = mpsc::channel::<DriverEvent>(128);
            let driver_cancel = state.driver_cancel.clone();

            let mut driver_handle = if self.scripted {
                let is_resume = params.is_resume && nudge.is_none();
                let decs = params.decisions.clone();
                let txt = params.initial_text.clone();
                tokio::spawn(async move {
                    if is_resume {
                        resume_scripted(decs, tx, driver_cancel).await;
                    } else {
                        run_scripted(txt, tx, driver_cancel).await;
                    }
                })
            } else {
                let hist = if nudge.is_some() {
                    self.store.read(&params.session_id).await.unwrap_or_default()
                } else {
                    params.history.clone()
                };
                let decs = if nudge.is_some() {
                    Vec::new()
                } else {
                    params.decisions.clone()
                };
                let qas = if nudge.is_some() {
                    Vec::new()
                } else {
                    params.question_answers.clone()
                };
                let remaining_steps = state.budgets.max_steps.saturating_sub(state.steps);
                let remaining_tool_calls = state.budgets.max_tool_calls.saturating_sub(state.tool_calls);
                self.spawn_openai_driver(
                    params.session_id.clone(),
                    hist,
                    space_id.clone(),
                    bot_id.clone(),
                    params.agent_name.clone(),
                    turn_mode,
                    decs,
                    qas,
                    nudge.clone(),
                    remaining_steps,
                    state.budgets.max_tool_calls,
                    remaining_tool_calls,
                    steer_queue.clone(),
                    tx,
                    driver_cancel,
                )
            };

            let mut broke_early = false;
            loop {
                tokio::select! {
                    biased;
                    _ = state.cancel.cancelled() => {
                        state.driver_cancel.cancel();
                        broke_early = true;
                        break;
                    }
                    maybe_ev = rx.recv() => {
                        let Some(ev) = maybe_ev else {
                            break;
                        };
                        if matches!(ev, DriverEvent::Done) {
                            break;
                        }
                        self.consume(ev, &params.session_id, state).await;
                        if state.failure.is_some() {
                            state.driver_cancel.cancel();
                            broke_early = true;
                            break;
                        }
                        if state.cancel.is_cancelled() {
                            state.driver_cancel.cancel();
                            broke_early = true;
                            break;
                        }
                    }
                }
            }
            drop(rx);
            if broke_early {
                state.driver_cancel.cancel();
            }
            if !driver_handle.is_finished()
                && tokio::time::timeout(Duration::from_millis(200), &mut driver_handle)
                    .await
                    .is_err()
            {
                driver_handle.abort();
            }

            if state.timed_out.load(Ordering::SeqCst) {
                self.end(&params.session_id, state, "timeout", None, None).await;
                return;
            }
            if let Some((msg, code)) = state.failure.take() {
                /*
                 * A turn that ran out of steps still owes an answer, and by then it is
                 * usually holding one: the failing turn had fetched one of the two pages it
                 * was asked for and died with the text in its log and nothing in the
                 * transcript. One request with no tools offered turns "It ran out of model
                 * steps" into "here it is, and I could not get the other one" — a sentence
                 * a person can read without knowing what a step budget is.
                 */
                if code.as_deref() == Some("steps") && !self.scripted {
                    let history = self.store.read(&params.session_id).await.unwrap_or_default();
                    let nudge = "You have used this turn's step budget, so no more tool calls will run. Answer now, in prose, with what you already have — say what you found, and say plainly what you could not get.".to_string();
                    if self
                        .final_answer(
                            &params.session_id,
                            &history,
                            space_id.as_deref(),
                            turn_mode,
                            state,
                            nudge,
                        )
                        .await
                    {
                        self.end(&params.session_id, state, "completed", None, None)
                            .await;
                        return;
                    }
                }
                self.end(&params.session_id, state, "failed", Some(msg), code).await;
                return;
            }
            if state.cancel.is_cancelled() {
                self.end(&params.session_id, state, "aborted", None, None).await;
                return;
            }
            if !state.gates.is_empty() || !state.questions.is_empty() {
                return;
            }

            if !state.visible_text {
                let fresh_history = self
                    .store
                    .read(&params.session_id)
                    .await
                    .unwrap_or_else(|_| params.history.clone());
                let rescued = if self.scripted {
                    false
                } else {
                    self.rescue(
                        &params.session_id,
                        &fresh_history,
                        space_id.as_deref(),
                        turn_mode,
                        state,
                    )
                    .await
                };
                if rescued {
                    self.end(&params.session_id, state, "completed", None, None).await;
                    return;
                }
                self.end(
                    &params.session_id,
                    state,
                    "failed",
                    Some("The model returned no reply. Try again, or rephrase the request.".to_string()),
                    Some("silent".to_string()),
                )
                .await;
                return;
            }

            let promised = if !state.called_since_said {
                state
                    .last_said
                    .as_deref()
                    .filter(|s| looks_like_a_promise(s))
                    .map(str::to_string)
            } else {
                None
            };

            if let Some(p) = promised {
                if nudge.is_some() {
                    self.end(
                        &params.session_id,
                        state,
                        "failed",
                        Some("It said what it was going to do and then stopped without doing it, twice. Nothing above it was done. Name the file or the page you mean, or ask again.".to_string()),
                        Some("promise".to_string()),
                    )
                    .await;
                    return;
                }
                if state.steps >= state.budgets.max_steps {
                    self.end(&params.session_id, state, "completed", None, None).await;
                    return;
                }
                nudge = Some(continuation_for(&p));
                continue;
            }

            self.end(&params.session_id, state, "completed", None, None).await;
            return;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_openai_driver(
        &self,
        session_id: String,
        history: Vec<SessionEvent>,
        space_id: Option<String>,
        bot_id: Option<String>,
        agent_name: String,
        mode: TurnMode,
        decisions: Vec<(String, bool)>,
        question_answers: Vec<(String, String)>,
        nudge: Option<String>,
        remaining_steps: u64,
        max_tool_calls: u64,
        remaining_tool_calls: u64,
        steer_queue: Arc<Mutex<Vec<String>>>,
        tx: mpsc::Sender<DriverEvent>,
        cancel: CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        let settings = self.settings.clone();
        let bots = self.bots.clone();
        let secrets = self.secrets.clone();
        let probe_cache = self.probe_cache.clone();
        let memory = self.memory.clone();
        let checkpoints = self.checkpoints.clone();
        let scheduler = self.scheduler.clone();
        let plugins = self.plugins.clone();
        let team = self.team.clone();

        tokio::spawn(async move {
            let resolved = match Self::resolve_model_config(
                &settings,
                &bots,
                &secrets,
                &probe_cache,
                bot_id.as_deref(),
            )
            .await
            {
                Ok(c) => c,
                Err(problem) => {
                    let _ = tx
                        .send(DriverEvent::Error {
                            message: problem,
                            code: Some("model".to_string()),
                        })
                        .await;
                    return;
                }
            };

            let bot = bots.resolve_bot(bot_id.as_deref()).await;
            let preset = bot.permission_preset;
            let allowed_plugins = Some(bot.enabled_plugins.clone());
            let bot_mem = bots.memory_store_for(&bot.id).ok().map(Arc::new);
            let current_settings = settings.load().await;
            let root = match workspace_in(&current_settings, space_id.as_deref()) {
                Some(r) => match fs::metadata(&r).await {
                    Ok(m) if m.is_dir() => Some(r),
                    _ => None,
                },
                None => None,
            };

            let offered = Self::offered_tools(
                root.as_deref(),
                mode,
                preset,
                &plugins,
                bot_id.as_deref(),
                allowed_plugins.as_deref(),
            )
            .await;
            let schemas: Vec<OpenAiTool> = offered
                .iter()
                .map(|t| OpenAiTool {
                    kind: "function".to_string(),
                    function: OpenAiToolFn {
                        name: t.name.clone(),
                        description: t.description.clone(),
                        parameters: t.parameters_schema.clone(),
                    },
                })
                .collect();
            let offered_by_name: HashMap<String, ToolDefinition> =
                offered.iter().map(|t| (t.name.clone(), t.clone())).collect();

            let extensions = plugins
                .prompt_sections(bot_id.as_deref(), allowed_plugins.as_deref())
                .await;
            let prompt_tools: Vec<PromptToolInfo> = offered
                .iter()
                .map(|t| PromptToolInfo {
                    name: t.name.clone(),
                    description: t.description.clone(),
                })
                .collect();
            let space_notes = match root.as_deref() {
                Some(r) => Some(read_space_notes(r).await),
                None => None,
            };
            let user_mem = memory.read().await;
            let bot_mem_text = match &bot_mem {
                Some(m) => m.read().await,
                None => String::new(),
            };
            let is_room = history.iter().any(|e| {
                matches!(
                    e,
                    SessionEvent::SessionCreated {
                        kind: Some(SessionKind::Room),
                        ..
                    }
                )
            });
            let room_mem_text = if is_room {
                match team.room_memory_for(&session_id) {
                    Ok(m) => m.read().await,
                    Err(_) => String::new(),
                }
            } else {
                String::new()
            };
            let summary = summary_of(&history);

            let system = compose_instruction(&PromptContext {
                agent_name: &bot.name,
                bot_role: (!bot.role.is_empty()).then_some(bot.role.as_str()),
                bot_instructions: (!bot.instructions.is_empty()).then_some(bot.instructions.as_str()),
                bot_memory: (!bot_mem_text.is_empty()).then_some(bot_mem_text.as_str()),
                room_memory: (!room_mem_text.is_empty()).then_some(room_mem_text.as_str()),
                workspace_root: root.as_deref(),
                memory: (!user_mem.is_empty()).then_some(user_mem.as_str()),
                space: space_notes.as_ref(),
                tools: &prompt_tools,
                summary: summary.as_deref(),
                mode,
                extensions: &extensions,
            });

            let tool_ctx = Arc::new(ToolContext {
                workspace_root: root.clone().unwrap_or_default(),
                cancel: cancel.clone(),
                session_id: session_id.clone(),
                space_id: space_id.clone(),
                bot_id: bot_id.clone(),
                memory: Some(memory.clone()),
                bot_memory: bot_mem.clone(),
                context_tokens: resolved.context_tokens,
            });

            let mut working = history;
            if let Some(ref nudge_text) = nudge {
                if !nudge_text.trim().is_empty() {
                    working.push(SessionEvent::UserMessage {
                        id: format!("working-{}", uuid::Uuid::new_v4()),
                        session_id: session_id.clone(),
                        at: Self::now_iso(),
                        turn_id: String::new(),
                        text: nudge_text.clone(),
                    });
                }
            }

            let mut seen_calls: HashMap<String, usize> = HashMap::new();
            /*
             * Per tool, the failures since it last worked, and the last reason it gave. A
             * tool that keeps failing is the same loop as a repeated call, one step out:
             * the arguments differ, the question does not.
             */
            let mut unproductive: HashMap<String, (usize, String)> = HashMap::new();
            let mut pending_decisions = Some(decisions);
            let mut pending_qas = Some(question_answers);
            let mut used_tool_calls: u64 = 0;

            let win = resolved.context_tokens.unwrap_or(FALLBACK_WINDOW);
            let usable = win.saturating_sub(reserve_for(win));
            let wire_budget = ((usable as f64 * 0.85) as u64).max(1024);

            for round in 0..BUDGET_MAX_STEPS {
                if cancel.is_cancelled() {
                    return;
                }

                if let Some(qas) = pending_qas.take() {
                    for (cid, ans) in qas {
                        let answer_text = format!("The person answered: {ans}");
                        let _ = tx
                            .send(DriverEvent::ToolResult {
                                call_id: cid.clone(),
                                tool: ASK_USER_TOOL_NAME.to_string(),
                                ok: true,
                                result: Value::String(answer_text.clone()),
                            })
                            .await;
                        working.push(SessionEvent::ToolResult {
                            id: format!("working-{}", uuid::Uuid::new_v4()),
                            session_id: session_id.clone(),
                            at: Self::now_iso(),
                            turn_id: String::new(),
                            call_id: cid,
                            tool: ASK_USER_TOOL_NAME.to_string(),
                            ok: true,
                            result: Value::String(answer_text),
                            synthetic: None,
                        });
                    }
                }

                if let Some(decs) = pending_decisions.take() {
                    for (cid, confirmed) in decs {
                        // A turn that resumed an earlier approval round already has a ToolResult
                        // recorded for that call_id; never re-execute it or emit a second result.
                        let already_answered = working.iter().any(|ev| {
                            matches!(ev, SessionEvent::ToolResult { call_id, .. } if call_id == &cid)
                        });
                        if already_answered {
                            continue;
                        }
                        let gate = working.iter().find_map(|ev| match ev {
                            SessionEvent::ApprovalRequested {
                                call_id,
                                tool,
                                args,
                                ..
                            } if call_id == &cid => Some((call_id.clone(), tool.clone(), args.clone())),
                            _ => None,
                        });
                        let Some((gate_cid, gate_tool, gate_args)) = gate else {
                            continue;
                        };
                        let def_opt = offered_by_name.get(&gate_tool).cloned().or_else(|| {
                            all_core_tools().into_iter().find(|t| t.name == gate_tool)
                        });
                        if !confirmed {
                            let _ = tx
                                .send(DriverEvent::ToolResult {
                                    call_id: gate_cid.clone(),
                                    tool: gate_tool.clone(),
                                    ok: false,
                                    result: Value::String(DECLINED_MSG.to_string()),
                                })
                                .await;
                            working.push(SessionEvent::ToolResult {
                                id: format!("working-{}", uuid::Uuid::new_v4()),
                                session_id: session_id.clone(),
                                at: Self::now_iso(),
                                turn_id: String::new(),
                                call_id: gate_cid,
                                tool: gate_tool,
                                ok: false,
                                result: Value::String(DECLINED_MSG.to_string()),
                                synthetic: None,
                            });
                            continue;
                        }
                        let Some(def) = def_opt else {
                            let msg = format!("\"{gate_tool}\" cannot run here.");
                            Self::emit_tool_err(
                                &tx,
                                &mut working,
                                &session_id,
                                &gate_cid,
                                &gate_tool,
                                msg,
                            )
                            .await;
                            continue;
                        };
                        if root.is_none() && def.requires_workspace {
                            let msg = format!(
                                "This conversation's Space is no longer available, so \"{gate_tool}\" cannot run. Pick a Space in the Space panel before trying again."
                            );
                            Self::emit_tool_err(
                                &tx,
                                &mut working,
                                &session_id,
                                &gate_cid,
                                &gate_tool,
                                msg,
                            )
                            .await;
                            continue;
                        }

                        let (outcome, ckpt) = Self::execute_with_checkpoint(
                            &checkpoints,
                            &session_id,
                            &gate_cid,
                            &def,
                            gate_args,
                            tool_ctx.clone(),
                        )
                        .await;
                        if let Some((ckpt_id, paths)) = ckpt {
                            let _ = tx
                                .send(DriverEvent::CheckpointCreated {
                                    checkpoint_id: ckpt_id,
                                    call_id: gate_cid.clone(),
                                    tool: gate_tool.clone(),
                                    paths,
                                })
                                .await;
                        }
                        let _ = tx
                            .send(DriverEvent::ToolResult {
                                call_id: gate_cid.clone(),
                                tool: gate_tool.clone(),
                                ok: outcome.ok,
                                result: outcome.result.clone(),
                            })
                            .await;
                        working.push(SessionEvent::ToolResult {
                            id: format!("working-{}", uuid::Uuid::new_v4()),
                            session_id: session_id.clone(),
                            at: Self::now_iso(),
                            turn_id: String::new(),
                            call_id: gate_cid,
                            tool: gate_tool,
                            ok: outcome.ok,
                            result: outcome.result,
                            synthetic: None,
                        });
                    }
                }

                let _ = tx.send(DriverEvent::Step).await;
                if round >= remaining_steps {
                    return;
                }

                let steers: Vec<String> = {
                    let mut q = steer_queue.lock().await;
                    std::mem::take(&mut *q)
                };
                let Ok(_permit) = scheduler
                    .acquire(&resolved.url, resolved.max_concurrent, &cancel)
                    .await
                else {
                    if !steers.is_empty() {
                        let mut q = steer_queue.lock().await;
                        let mut restored = steers;
                        restored.append(&mut *q);
                        *q = restored;
                    }
                    return;
                };

                for steer_text in steers {
                    let _ = tx
                        .send(DriverEvent::UserSteer {
                            text: steer_text.clone(),
                        })
                        .await;
                    working.push(SessionEvent::UserSteer {
                        id: format!("working-{}", uuid::Uuid::new_v4()),
                        session_id: session_id.clone(),
                        at: Self::now_iso(),
                        turn_id: String::new(),
                        text: steer_text,
                    });
                }

                let wire_msgs = trim_tool_outputs_for_budget(
                    messages_from(&working, &system, bot_id.as_deref()),
                    wire_budget,
                );

                let mut stream_rx = chat_stream(ChatRequest {
                    url: resolved.url.clone(),
                    model: resolved.model.clone(),
                    api_key: resolved.api_key.clone(),
                    messages: wire_msgs,
                    tools: schemas.clone(),
                    sampling: resolved.sampling.clone(),
                    idle_timeout_ms: None,
                    stream_usage: true,
                    cancel: cancel.clone(),
                });

                let mut text = String::new();
                let mut reasoning = String::new();
                let mut calls = Vec::new();

                while let Some(item) = stream_rx.recv().await {
                    match item {
                        Ok(ChatChunk::Reasoning(r)) => {
                            reasoning.push_str(&r);
                            let _ = tx
                                .send(DriverEvent::Reasoning {
                                    text: r,
                                    partial: true,
                                })
                                .await;
                        }
                        Ok(ChatChunk::Text(t)) => {
                            text.push_str(&t);
                            let _ = tx
                                .send(DriverEvent::Text {
                                    text: t,
                                    partial: true,
                                })
                                .await;
                        }
                        Ok(ChatChunk::ToolCalls(c)) => {
                            calls = c;
                        }
                        Ok(ChatChunk::Usage { .. }) => {}
                        Err(err) => {
                            let _ = tx
                                .send(DriverEvent::Error {
                                    message: err,
                                    code: Some("model".to_string()),
                                })
                                .await;
                            return;
                        }
                    }
                }
                drop(_permit);

                if cancel.is_cancelled() {
                    return;
                }

                if !text.trim().is_empty() {
                    let r_opt = (!reasoning.trim().is_empty()).then_some(reasoning.clone());
                    let _ = tx
                        .send(DriverEvent::Message {
                            text: text.clone(),
                            reasoning: r_opt.clone(),
                        })
                        .await;
                    working.push(SessionEvent::AssistantMessage {
                        id: format!("working-{}", uuid::Uuid::new_v4()),
                        session_id: session_id.clone(),
                        at: Self::now_iso(),
                        turn_id: String::new(),
                        author: agent_name.clone(),
                        bot_id: bot_id.clone(),
                        text,
                        reasoning: r_opt,
                        reasoning_ms: None,
                    });
                } else if !reasoning.trim().is_empty() {
                    if calls.is_empty() {
                        let _ = tx
                            .send(DriverEvent::Message {
                                text: String::new(),
                                reasoning: Some(reasoning.clone()),
                            })
                            .await;
                    } else {
                        let _ = tx
                            .send(DriverEvent::ReasoningMessage {
                                reasoning: reasoning.clone(),
                            })
                            .await;
                        working.push(SessionEvent::AssistantMessage {
                            id: format!("working-{}", uuid::Uuid::new_v4()),
                            session_id: session_id.clone(),
                            at: Self::now_iso(),
                            turn_id: String::new(),
                            author: agent_name.clone(),
                            bot_id: bot_id.clone(),
                            text: String::new(),
                            reasoning: Some(reasoning),
                            reasoning_ms: None,
                        });
                    }
                }

                if calls.is_empty() {
                    let _ = tx.send(DriverEvent::Done).await;
                    return;
                }

                for (call_idx, call) in calls.into_iter().enumerate() {
                    if used_tool_calls >= remaining_tool_calls {
                        let _ = tx
                            .send(DriverEvent::Error {
                                message: format!(
                                    "It ran out of tool calls: this turn made {} and was still working. What it said above is how far it got — ask for a smaller piece, or raise Tool calls in Settings.",
                                    max_tool_calls
                                ),
                                code: Some("tools".to_string()),
                            })
                            .await;
                        return;
                    }
                    used_tool_calls += 1;

                    let call_id = if !call.id.is_empty() {
                        call.id
                    } else {
                        format!("call_{round}_{call_idx}")
                    };
                    let parsed_args = parse_tool_arguments(&call.function.arguments);
                    let args = parsed_args.clone().unwrap_or_default();
                    let _ = tx
                        .send(DriverEvent::ToolCall {
                            call_id: call_id.clone(),
                            tool: call.function.name.clone(),
                            args: args.clone(),
                        })
                        .await;
                    working.push(SessionEvent::ToolCall {
                        id: format!("working-{}", uuid::Uuid::new_v4()),
                        session_id: session_id.clone(),
                        at: Self::now_iso(),
                        turn_id: String::new(),
                        call_id: call_id.clone(),
                        tool: call.function.name.clone(),
                        args: args.clone(),
                    });

                    if let Err(problem) = parsed_args {
                        let msg = format!(
                            "The arguments for {} were not valid JSON ({problem}). Send a valid JSON object matching the tool schema.",
                            call.function.name
                        );
                        Self::emit_tool_err(&tx, &mut working, &session_id, &call_id, &call.function.name, msg).await;
                        continue;
                    }

                    let Some(def) = offered_by_name.get(&call.function.name).cloned() else {
                        let is_known_plan = mode == TurnMode::Plan
                            && all_core_tools().iter().any(|t| t.name == call.function.name);
                        let msg = if is_known_plan {
                            format!(
                                "\"{}\" is disabled in Plan mode. Finish the plan without changing files.",
                                call.function.name
                            )
                        } else {
                            format!(
                                "There is no tool called \"{}\" available in this turn.",
                                call.function.name
                            )
                        };
                        Self::emit_tool_err(&tx, &mut working, &session_id, &call_id, &call.function.name, msg).await;
                        continue;
                    };

                    if root.is_none() && def.requires_workspace {
                        let msg = "No folder is chosen, so the file tools cannot run. Ask the person to pick one in the Space panel.".to_string();
                        Self::emit_tool_err(&tx, &mut working, &session_id, &call_id, &call.function.name, msg).await;
                        continue;
                    }

                    if call.function.name == ASK_USER_TOOL_NAME {
                        let question_text = args
                            .get("question")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("Could you clarify how you would like me to proceed?")
                            .to_string();
                        let opts: Option<Vec<String>> = args
                            .get("options")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                                    .take(5)
                                    .collect::<Vec<_>>()
                            })
                            .filter(|v| !v.is_empty());
                        let allow_freeform = args
                            .get("allowFreeform")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true);
                        let _ = tx
                            .send(DriverEvent::QuestionRequest {
                                call_id,
                                question: question_text,
                                options: opts,
                                allow_freeform: Some(allow_freeform),
                            })
                            .await;
                        return;
                    }

                    let default_needs_approval = if let Some(ref pred) = def.needs_approval {
                        pred(&args, &tool_ctx).await
                    } else {
                        false
                    };
                    match evaluate_policy(preset, &def, default_needs_approval) {
                        PermissionDecision::Deny(reason) => {
                            Self::emit_tool_err(&tx, &mut working, &session_id, &call_id, &call.function.name, reason).await;
                            continue;
                        }
                        PermissionDecision::Ask => {
                            let desc = describe_gate(&call.function.name, &args, root.as_deref()).await;
                            let _ = tx
                                .send(DriverEvent::ApprovalRequest {
                                    call_id,
                                    tool: call.function.name,
                                    args,
                                    hint: Some(desc.hint),
                                    preview: desc.preview,
                                })
                                .await;
                            return;
                        }
                        PermissionDecision::Allow => {}
                    }

                    let key = canonical_tool_key(&call.function.name, &args);
                    let attempts = seen_calls.get(&key).copied().unwrap_or(0) + 1;
                    seen_calls.insert(key, attempts);
                    if attempts >= 3 {
                        let loop_msg = "You have already made this exact call twice. It will not answer differently a third time. Change the approach, or tell the person what you found so far.".to_string();
                        Self::emit_tool_err(&tx, &mut working, &session_id, &call_id, &call.function.name, loop_msg).await;
                        continue;
                    }

                    /*
                     * A tool that has failed three times this turn will not answer on the
                     * fourth, whatever the arguments say. The refusal is a result rather
                     * than an error, so the turn goes on and can still answer.
                     */
                    if let Some((fails, reason)) = unproductive.get(&call.function.name) {
                        if *fails >= STUCK_TOOL_FAILURES {
                            let stuck_msg = format!(
                                "{} has failed {} times this turn and the last reason was: {}. Do not call it again in this turn — answer with what you already have, and say what you could not get.",
                                call.function.name, fails, reason
                            );
                            Self::emit_tool_err(&tx, &mut working, &session_id, &call_id, &call.function.name, stuck_msg).await;
                            continue;
                        }
                    }

                    let (outcome, ckpt) = Self::execute_with_checkpoint(
                        &checkpoints,
                        &session_id,
                        &call_id,
                        &def,
                        args,
                        tool_ctx.clone(),
                    )
                    .await;
                    /*
                     * A call that worked says the tool is usable for this turn, so its
                     * failures start over: refusing the fourth fetch because three earlier
                     * ones hit dead addresses would take away a tool that is now working.
                     */
                    if outcome.ok {
                        unproductive.remove(&call.function.name);
                    } else {
                        let reason: String = match outcome.result.as_str() {
                            Some(s) => s.chars().take(200).collect(),
                            None => "no reason given".to_string(),
                        };
                        let entry = unproductive
                            .entry(call.function.name.clone())
                            .or_insert((0, String::new()));
                        entry.0 += 1;
                        entry.1 = reason;
                    }
                    if let Some((ckpt_id, paths)) = ckpt {
                        let _ = tx
                            .send(DriverEvent::CheckpointCreated {
                                checkpoint_id: ckpt_id,
                                call_id: call_id.clone(),
                                tool: call.function.name.clone(),
                                paths,
                            })
                            .await;
                    }
                    let _ = tx
                        .send(DriverEvent::ToolResult {
                            call_id: call_id.clone(),
                            tool: call.function.name.clone(),
                            ok: outcome.ok,
                            result: outcome.result.clone(),
                        })
                        .await;
                    working.push(SessionEvent::ToolResult {
                        id: format!("working-{}", uuid::Uuid::new_v4()),
                        session_id: session_id.clone(),
                        at: Self::now_iso(),
                        turn_id: String::new(),
                        call_id,
                        tool: call.function.name,
                        ok: outcome.ok,
                        result: outcome.result,
                        synthetic: None,
                    });
                }
            }

            let _ = tx
                .send(DriverEvent::Error {
                    message: "The turn kept asking for tools without finishing. Ask it to do one smaller thing at a time.".to_string(),
                    code: Some("steps".to_string()),
                })
                .await;
        })
    }

    async fn emit_tool_err(
        tx: &mpsc::Sender<DriverEvent>,
        working: &mut Vec<SessionEvent>,
        session_id: &str,
        call_id: &str,
        tool: &str,
        msg: String,
    ) {
        let _ = tx
            .send(DriverEvent::ToolResult {
                call_id: call_id.to_string(),
                tool: tool.to_string(),
                ok: false,
                result: Value::String(msg.clone()),
            })
            .await;
        working.push(SessionEvent::ToolResult {
            id: format!("working-{}", uuid::Uuid::new_v4()),
            session_id: session_id.to_string(),
            at: Self::now_iso(),
            turn_id: String::new(),
            call_id: call_id.to_string(),
            tool: tool.to_string(),
            ok: false,
            result: Value::String(msg),
            synthetic: None,
        });
    }

    async fn execute_with_checkpoint(
        checkpoints: &CheckpointStore,
        session_id: &str,
        call_id: &str,
        def: &ToolDefinition,
        args: HashMap<String, Value>,
        ctx: Arc<ToolContext>,
    ) -> (ToolOutcome, Option<(String, Vec<String>)>) {
        if def.requires_workspace && ctx.workspace_root.is_empty() {
            return (
                ToolOutcome::failed(format!(
                    "This conversation's Space is no longer available, so \"{}\" cannot run.",
                    def.name
                )),
                None,
            );
        }
        let paths = checkpoint_paths_for(&def.name, &args);
        let captured = if !paths.is_empty() && !ctx.workspace_root.is_empty() {
            checkpoints
                .capture(session_id, call_id, &def.name, &ctx.workspace_root, &paths)
                .await
        } else {
            None
        };
        let outcome = (def.execute)(args, ctx.clone()).await;
        if outcome.ok {
            if let Some(cap) = captured {
                checkpoints
                    .record_after(session_id, &cap.checkpoint_id, &ctx.workspace_root)
                    .await;
                return (outcome, Some((cap.checkpoint_id, cap.paths)));
            }
        }
        (outcome, None)
    }

    async fn offered_tools(
        root: Option<&str>,
        mode: TurnMode,
        preset: PermissionPreset,
        plugins: &PluginHost,
        bot_id: Option<&str>,
        allowed_plugins: Option<&[String]>,
    ) -> Vec<ToolDefinition> {
        let base = all_core_tools();
        let plugin_tools = plugins
            .registered_tools_for_bot(bot_id, allowed_plugins)
            .await;
        let mut seen: HashSet<String> = base.iter().map(|t| t.name.clone()).collect();
        let mut combined = base;
        for pt in plugin_tools {
            if seen.insert(pt.name.clone()) {
                combined.push(pt);
            }
        }
        let available: Vec<ToolDefinition> = if root.is_none() {
            combined
                .into_iter()
                .filter(|t| !t.requires_workspace)
                .collect()
        } else {
            combined
        };
        let mut filtered = filter_tools_for_policy(available, preset);
        if mode == TurnMode::Plan {
            filtered.retain(|t| !is_mutating_tool(t));
        }
        filtered
    }

    async fn resolve_model_config(
        settings: &SettingsStore,
        bots: &BotStore,
        secrets: &SecretVault,
        probe_cache: &ProbeCache,
        bot_id: Option<&str>,
    ) -> Result<ResolvedConfig, String> {
        let current = settings.load().await;
        let bot = bots.resolve_bot(bot_id).await;
        let ep = endpoint_in(&current, bot.endpoint_id.as_deref());
        let api_key = secrets.resolve(ep.auth_ref.as_deref());
        let facts = probe_cache
            .server_facts_for(&ep.url, ep.model.as_deref(), api_key.as_deref())
            .await;
        let model_name = ep
            .model
            .clone()
            .or_else(|| facts.as_ref().and_then(|f| f.model.clone()));
        let mode = bot
            .sampling_mode
            .as_deref()
            .or(ep.sampling_mode.as_deref())
            .or(current.sampling_mode.as_deref());
        let sampling = sampling_for(model_name.as_deref(), mode);
        Ok(ResolvedConfig {
            url: ep.url,
            model: ep.model,
            api_key,
            context_tokens: facts.and_then(|f| f.context_tokens),
            sampling,
            max_concurrent: ep.max_concurrent,
        })
    }

    /// Asks the model once more for the answer it thought instead of said.
    async fn rescue(
        &self,
        session_id: &str,
        history: &[SessionEvent],
        space_id: Option<&str>,
        turn_mode: TurnMode,
        state: &mut TurnState,
    ) -> bool {
        let reasoning = state.silent_reasoning.as_deref().unwrap_or("").trim();
        let nudge = if !reasoning.is_empty() {
            let tail: String = reasoning
                .chars()
                .rev()
                .take(2000)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            format!("While thinking, you wrote: {tail}\n\nYou never wrote the answer. Write it now, as prose, without calling a tool.")
        } else {
            "Your last reply had no words in it at all. Write the answer now, as prose, without calling a tool.".to_string()
        };
        self.final_answer(session_id, history, space_id, turn_mode, state, nudge)
            .await
    }

    /// One last request, with no tools offered, for words the turn owed and never said.
    ///
    /// Two turns arrive here: the one that thought and said nothing, and the one that spent
    /// its step budget still working. They differ only in the sentence the model reads, so
    /// they share one copy of the request — two copies of the instruction assembly is two
    /// copies that drift, and the one that drifts is the one nobody looks at.
    async fn final_answer(
        &self,
        session_id: &str,
        history: &[SessionEvent],
        space_id: Option<&str>,
        turn_mode: TurnMode,
        state: &mut TurnState,
        nudge: String,
    ) -> bool {
        if state.cancel.is_cancelled() {
            return false;
        }
        let Ok(resolved) = Self::resolve_model_config(
            &self.settings,
            &self.bots,
            &self.secrets,
            &self.probe_cache,
            state.bot_id.as_deref(),
        )
        .await
        else {
            return false;
        };

        let Ok(_permit) = self
            .scheduler
            .acquire(&resolved.url, resolved.max_concurrent, &state.cancel)
            .await
        else {
            return false;
        };

        let current_settings = self.settings.load().await;
        let root = match workspace_in(&current_settings, space_id) {
            Some(r) => match fs::metadata(&r).await {
                Ok(m) if m.is_dir() => Some(r),
                _ => None,
            },
            None => None,
        };
        let bot = self.bots.resolve_bot(state.bot_id.as_deref()).await;
        let user_mem = self.memory.read().await;
        let bot_mem = self.bots.memory_store_for(&bot.id).ok();
        let bot_mem_text = match bot_mem {
            Some(m) => m.read().await,
            None => String::new(),
        };
        let is_room = history.iter().any(|e| {
            matches!(
                e,
                SessionEvent::SessionCreated {
                    kind: Some(SessionKind::Room),
                    ..
                }
            )
        });
        let room_mem_text = if is_room {
            match self.team.room_memory_for(session_id) {
                Ok(m) => m.read().await,
                Err(_) => String::new(),
            }
        } else {
            String::new()
        };
        let extensions = self
            .plugins
            .prompt_sections(Some(&bot.id), Some(&bot.enabled_plugins))
            .await;
        let space_notes = match root.as_deref() {
            Some(r) => Some(read_space_notes(r).await),
            None => None,
        };
        let system = if root.is_some()
            || !user_mem.is_empty()
            || !bot_mem_text.is_empty()
            || !room_mem_text.is_empty()
            || !extensions.is_empty()
        {
            compose_instruction(&PromptContext {
                agent_name: &bot.name,
                bot_role: (!bot.role.is_empty()).then_some(bot.role.as_str()),
                bot_instructions: (!bot.instructions.is_empty()).then_some(bot.instructions.as_str()),
                bot_memory: (!bot_mem_text.is_empty()).then_some(bot_mem_text.as_str()),
                room_memory: (!room_mem_text.is_empty()).then_some(room_mem_text.as_str()),
                workspace_root: root.as_deref(),
                memory: (!user_mem.is_empty()).then_some(user_mem.as_str()),
                space: space_notes.as_ref(),
                tools: &[],
                summary: summary_of(history).as_deref(),
                mode: turn_mode,
                extensions: &extensions,
            })
        } else {
            FALLBACK_SYSTEM.to_string()
        };

        let win = resolved.context_tokens.unwrap_or(FALLBACK_WINDOW);
        let usable = win.saturating_sub(reserve_for(win));
        let wire_budget = ((usable as f64 * 0.85) as u64).max(1024);

        let mut msgs = messages_from(history, &system, state.bot_id.as_deref());
        msgs.push(ChatMessage::User { content: nudge });
        let msgs = trim_tool_outputs_for_budget(msgs, wire_budget);

        let mut rx = chat_stream(ChatRequest {
            url: resolved.url,
            model: resolved.model,
            api_key: resolved.api_key,
            messages: msgs,
            tools: Vec::new(),
            sampling: resolved.sampling,
            idle_timeout_ms: None,
            stream_usage: false,
            cancel: state.cancel.clone(),
        });

        let mut text = String::new();
        let mut errored = false;
        while let Some(item) = rx.recv().await {
            match item {
                Ok(ChatChunk::Text(t)) => text.push_str(&t),
                Err(err) => {
                    eprintln!("moss-agent: final_answer stream error in {session_id}: {err}");
                    errored = true;
                    break;
                }
                _ => {}
            }
        }
        drop(_permit);
        let answer = text.trim().to_string();
        if errored || state.cancel.is_cancelled() || answer.is_empty() {
            return false;
        }
        let ev = SessionEvent::AssistantMessage {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            at: Self::now_iso(),
            turn_id: state.turn_id.clone(),
            author: state.agent_name.clone(),
            bot_id: state.bot_id.clone(),
            text: answer,
            reasoning: None,
            reasoning_ms: None,
        };
        if self.append(session_id, &[ev]).await.is_ok() {
            state.visible_text = true;
            true
        } else {
            false
        }
    }

    async fn consume(&self, event: DriverEvent, session_id: &str, state: &mut TurnState) {
        match event {
            DriverEvent::Step => {
                state.steps += 1;
                state.thought_started = None;
                state.thought_ms = None;
                if state.steps > state.budgets.max_steps {
                    state.failure = Some((
                        format!(
                            "It ran out of model steps: this turn went back to the model {} times and was still working. What it said above is how far it got — ask for a smaller piece, or raise Model steps in Settings.",
                            state.budgets.max_steps
                        ),
                        Some("steps".to_string()),
                    ));
                }
            }
            DriverEvent::Text { text, partial } => {
                if partial {
                    if state.thought_ms.is_none() {
                        if let Some(started) = state.thought_started {
                            state.thought_ms = Some(started.elapsed().as_millis() as u64);
                        }
                    }
                    (self.emit)(AgentUiEvent::TurnDelta {
                        session_id: session_id.to_string(),
                        channel: "text".to_string(),
                        text,
                    });
                }
            }
            DriverEvent::Reasoning { text, partial } => {
                if partial {
                    if state.thought_started.is_none() {
                        state.thought_started = Some(Instant::now());
                    }
                    (self.emit)(AgentUiEvent::TurnDelta {
                        session_id: session_id.to_string(),
                        channel: "reasoning".to_string(),
                        text,
                    });
                }
            }
            DriverEvent::Message { text, reasoning } => {
                let trimmed = text.trim().to_string();
                let r_trimmed = reasoning
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                if trimmed.is_empty() {
                    state.silent_reasoning = r_trimmed;
                    return;
                }
                let reasoning_ms = if r_trimmed.is_some() {
                    state.thought_ms
                } else {
                    None
                };
                let ev = SessionEvent::AssistantMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    author: state.agent_name.clone(),
                    bot_id: state.bot_id.clone(),
                    text: trimmed.clone(),
                    reasoning: r_trimmed,
                    reasoning_ms,
                };
                let _ = self.append(session_id, &[ev]).await;
                state.visible_text = true;
                state.last_said = Some(trimmed);
                state.called_since_said = false;
            }
            DriverEvent::ReasoningMessage { reasoning } => {
                let r_trimmed = reasoning.trim().to_string();
                if r_trimmed.is_empty() {
                    return;
                }
                let reasoning_ms = state
                    .thought_ms
                    .or_else(|| state.thought_started.map(|s| s.elapsed().as_millis() as u64));
                let ev = SessionEvent::AssistantMessage {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    author: state.agent_name.clone(),
                    bot_id: state.bot_id.clone(),
                    text: String::new(),
                    reasoning: Some(r_trimmed),
                    reasoning_ms,
                };
                let _ = self.append(session_id, &[ev]).await;
            }
            DriverEvent::ToolCall {
                call_id,
                tool,
                args,
            } => {
                Self::charge_once(state, &call_id);
                state.calls.insert(call_id.clone(), tool.clone());
                state.called_since_said = true;
                let ev = SessionEvent::ToolCall {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    call_id,
                    tool,
                    args,
                };
                let _ = self.append(session_id, &[ev]).await;
            }
            DriverEvent::ToolResult {
                call_id,
                tool,
                ok,
                result,
            } => {
                state.calls.remove(&call_id);
                if !ok {
                    state.tool_errors += 1;
                }
                let ev = SessionEvent::ToolResult {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    call_id,
                    tool,
                    ok,
                    result,
                    synthetic: None,
                };
                let _ = self.append(session_id, &[ev]).await;
            }
            DriverEvent::ApprovalRequest {
                call_id,
                tool,
                args,
                hint,
                preview,
            } => {
                Self::charge_once(state, &call_id);
                state.gates.insert(call_id.clone());
                state.called_since_said = true;
                let ev = SessionEvent::ApprovalRequested {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    call_id,
                    tool,
                    args,
                    hint,
                    preview,
                };
                let _ = self.append(session_id, &[ev]).await;
            }
            DriverEvent::QuestionRequest {
                call_id,
                question,
                options,
                allow_freeform,
            } => {
                Self::charge_once(state, &call_id);
                state.questions.insert(call_id.clone());
                state.called_since_said = true;
                let ev = SessionEvent::QuestionRequested {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    call_id,
                    question,
                    options,
                    allow_freeform,
                };
                let _ = self.append(session_id, &[ev]).await;
            }
            DriverEvent::CheckpointCreated {
                checkpoint_id,
                call_id,
                tool,
                paths,
            } => {
                let ev = SessionEvent::CheckpointCreated {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    checkpoint_id,
                    call_id,
                    tool,
                    paths,
                };
                let _ = self.append(session_id, &[ev]).await;
            }
            DriverEvent::UserSteer { text } => {
                let ev = SessionEvent::UserSteer {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    text,
                };
                let _ = self.append(session_id, &[ev]).await;
            }
            DriverEvent::Error { message, code } => {
                state.failure = Some((message, code));
            }
            DriverEvent::Done => {}
        }
    }

    fn charge_once(state: &mut TurnState, call_id: &str) {
        if !state.charged.insert(call_id.to_string()) {
            return;
        }
        state.tool_calls += 1;
        if state.tool_calls > state.budgets.max_tool_calls {
            state.failure = Some((
                format!(
                    "It ran out of tool calls: this turn made {} and was still working. What it said above is how far it got — ask for a smaller piece, or raise Tool calls in Settings.",
                    state.budgets.max_tool_calls
                ),
                Some("tools".to_string()),
            ));
        }
    }

    async fn end(
        &self,
        session_id: &str,
        state: &mut TurnState,
        kind: &str,
        message: Option<String>,
        code: Option<String>,
    ) {
        let mut closing = Vec::new();
        for (call_id, tool) in state.calls.drain() {
            closing.push(SessionEvent::ToolResult {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: state.turn_id.clone(),
                call_id,
                tool,
                ok: false,
                result: Value::String(if kind == "aborted" {
                    "The turn was stopped before this call returned.".to_string()
                } else {
                    "The turn ended before this call returned.".to_string()
                }),
                synthetic: Some(true),
            });
        }
        let outcome = TurnOutcome {
            steps: state.steps,
            tool_calls: state.tool_calls,
            tool_errors: state.tool_errors,
            duration_ms: state.started_at.elapsed().as_millis() as u64,
        };
        match kind {
            "completed" => {
                closing.push(SessionEvent::TurnCompleted {
                    id: uuid::Uuid::new_v4().to_string(),
                    session_id: session_id.to_string(),
                    at: Self::now_iso(),
                    turn_id: state.turn_id.clone(),
                    outcome: Some(outcome),
                });
                if let Some(ref bid) = state.bot_id {
                    self.team.inbox.drain(bid).await;
                }
            }
            "aborted" => closing.push(SessionEvent::TurnAborted {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: state.turn_id.clone(),
                outcome: Some(outcome),
            }),
            "timeout" => closing.push(SessionEvent::TurnFailed {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: state.turn_id.clone(),
                code: Some("timeout".to_string()),
                message: "It ran out of time before it finished. Ask for something smaller, or raise Turn timeout in Settings.".to_string(),
                outcome: Some(outcome),
            }),
            _ => closing.push(SessionEvent::TurnFailed {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: state.turn_id.clone(),
                code,
                message: message.unwrap_or_else(|| "The turn failed.".to_string()),
                outcome: Some(outcome),
            }),
        }
        let _ = self.append(session_id, &closing).await;
    }

    async fn close_abandoned(
        &self,
        session_id: &str,
        events: &[SessionEvent],
        close_interrupted: bool,
    ) -> Result<(), String> {
        let gates = pending_gates_in(events);
        let questions = pending_questions_in(events);
        let calls = unanswered_calls_in(events);
        let interrupted = interrupted_turn_in(events);
        if gates.is_empty()
            && questions.is_empty()
            && calls.is_empty()
            && (!close_interrupted || interrupted.is_none())
        {
            return Ok(());
        }
        let Some(turn_id) = newest_turn_id(events).map(str::to_string) else {
            return Ok(());
        };
        let mut closing = Vec::new();
        for g in gates {
            closing.push(SessionEvent::ApprovalDecided {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: turn_id.clone(),
                call_id: g.call_id,
                confirmed: false,
                synthetic: Some(true),
            });
        }
        for q in questions {
            closing.push(SessionEvent::QuestionAnswered {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: turn_id.clone(),
                call_id: q.call_id,
                answer: String::new(),
                synthetic: Some(true),
            });
        }
        for (cid, tool) in calls {
            closing.push(SessionEvent::ToolResult {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: session_id.to_string(),
                at: Self::now_iso(),
                turn_id: turn_id.clone(),
                call_id: cid,
                tool,
                ok: false,
                result: Value::String("The turn ended before this call ran.".to_string()),
                synthetic: Some(true),
            });
        }
        closing.push(SessionEvent::TurnAborted {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            at: Self::now_iso(),
            turn_id,
            outcome: Some(TurnOutcome {
                steps: 0,
                tool_calls: 0,
                tool_errors: 0,
                duration_ms: 0,
            }),
        });
        self.append(session_id, &closing).await
    }

    pub async fn append(&self, session_id: &str, events: &[SessionEvent]) -> Result<(), String> {
        self.store.append(session_id, events).await?;
        for ev in events {
            if matches!(ev, SessionEvent::TurnStarted { .. }) {
                (self.emit)(AgentUiEvent::SessionChanged {
                    session_id: session_id.to_string(),
                });
            }
            (self.emit)(AgentUiEvent::TurnEvent {
                session_id: session_id.to_string(),
                event: ev.clone(),
            });
        }
        Ok(())
    }

    fn now_iso() -> String {
        Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }
}

fn newest_started(events: &[SessionEvent]) -> (String, Option<String>) {
    for ev in events.iter().rev() {
        if let SessionEvent::TurnStarted {
            agent_name, bot_id, ..
        } = ev
        {
            return (agent_name.clone(), bot_id.clone());
        }
    }
    (AGENT_NAME.to_string(), None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn promise_detection_matches_invariants() {
        assert!(looks_like_a_promise("Let me check the song's context to give you an accurate answer."));
        assert!(looks_like_a_promise(
            "I already changed timeout to 60. Let me revert it back to 30 while keeping retries = 5."
        ));
        assert!(!looks_like_a_promise("Let me know if you want more."));
        assert!(!looks_like_a_promise("Done updating config.toml. Let me know if you want changes."));
        assert!(!looks_like_a_promise("Let me check that file?"));
        assert!(!looks_like_a_promise(&"Let me explain. ".repeat(30)));
    }

    #[test]
    fn repairs_trailing_commas_in_tool_args() {
        let parsed = parse_tool_arguments(r#"{"path": "notes.txt",}"#).unwrap();
        assert_eq!(parsed.get("path").and_then(|v| v.as_str()), Some("notes.txt"));
    }

    #[test]
    fn canonical_tool_key_ignores_key_order() {
        let mut a = HashMap::new();
        a.insert("first".to_string(), serde_json::json!(1));
        a.insert("second".to_string(), serde_json::json!({"y": 2, "x": 3}));
        let mut b = HashMap::new();
        b.insert("second".to_string(), serde_json::json!({"x": 3, "y": 2}));
        b.insert("first".to_string(), serde_json::json!(1));
        assert_eq!(
            canonical_tool_key("edit_file", &a),
            canonical_tool_key("edit_file", &b)
        );
    }

    #[test]
    fn should_capture_personal_requires_update_memory_tool() {
        assert!(!should_capture_personal(&["read_file", "list_dir"]));
        assert!(should_capture_personal(&["read_file", "update_memory"]));
    }

    #[tokio::test]
    async fn timeout_cancels_child_driver_token_and_records_timeout() {
        let dir = std::env::temp_dir().join(format!("moss-turn-timeout-{}", uuid::Uuid::new_v4()));
        let settings = Arc::new(SettingsStore::new(dir.clone()));
        let sessions = Arc::new(FileSessionStore::new(dir.join("sessions")));
        let memory = Arc::new(MemoryStore::new(dir.clone()));
        let bots = Arc::new(BotStore::new(dir.join("bots")));
        let checkpoints = Arc::new(CheckpointStore::new(dir.join("checkpoints")));
        let secrets = Arc::new(SecretVault::new());
        let probe_cache = Arc::new(ProbeCache::new());
        let scheduler = Arc::new(EndpointScheduler::new(1));
        let emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync> = Arc::new(|_| {});
        let team = Arc::new(TeamOrchestrator::new(
            sessions.clone(),
            bots.clone(),
            dir.join("rooms"),
            dir.join("bots"),
            emit.clone(),
        ));
        let plugins = Arc::new(PluginHost::new(
            dir.join("plugins"),
            settings.clone(),
            bots.clone(),
            team.clone(),
            secrets.clone(),
        ));
        let engine = TurnEngine::new(
            sessions.clone(),
            settings,
            memory,
            bots,
            checkpoints,
            secrets,
            probe_cache,
            scheduler,
            plugins,
            team,
            false,
            emit,
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            if let Ok((mut s, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf).await;
                let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                let _ = s.write_all(hdr.as_bytes()).await;
                let _ = s.flush().await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });

        let sid = uuid::Uuid::new_v4().to_string();
        let turn_id = uuid::Uuid::new_v4().to_string();
        let cancel = CancellationToken::new();
        let timed_out = Arc::new(AtomicBool::new(false));
        let mut state = TurnState {
            budgets: Budgets {
                max_steps: 4,
                max_tool_calls: 4,
                timeout_ms: 150,
            },
            turn_id: turn_id.clone(),
            cancel: cancel.clone(),
            driver_cancel: cancel.child_token(),
            timed_out: timed_out.clone(),
            started_at: Instant::now(),
            steps: 0,
            tool_calls: 0,
            tool_errors: 0,
            charged: HashSet::new(),
            calls: HashMap::new(),
            gates: HashSet::new(),
            questions: HashSet::new(),
            agent_name: AGENT_NAME.to_string(),
            bot_id: Some("moss".to_string()),
            visible_text: false,
            last_said: None,
            called_since_said: false,
            thought_started: None,
            thought_ms: None,
            silent_reasoning: None,
            failure: None,
        };
        let params = DriveParams {
            session_id: sid.clone(),
            turn_id,
            is_resume: false,
            agent_name: AGENT_NAME.to_string(),
            bot_id: Some("moss".to_string()),
            turn_mode: Some(TurnMode::Normal),
            history: Vec::new(),
            decisions: Vec::new(),
            question_answers: Vec::new(),
            initial_text: "wait".to_string(),
        };
        engine
            .settings
            .upsert_endpoint(crate::store::settings::UpsertEndpointInput {
                id: Some("slow".to_string()),
                name: "Slow".to_string(),
                url: format!("http://127.0.0.1:{}/v1", addr.port()),
                model: Some("test-model".to_string()),
                auth_ref: None,
                max_concurrent: None,
                sampling_mode: None,
            })
            .await
            .unwrap();
        engine.settings.set_default_endpoint("slow").await.unwrap();
        engine
            .probe_cache
            .remember_for(
                crate::protocol::ModelStatus {
                    url: format!("http://127.0.0.1:{}/v1", addr.port()),
                    ok: true,
                    model: Some("test-model".to_string()),
                    context_tokens: Some(32768),
                    context_source: Some("server".to_string()),
                    tools: Some(true),
                    sampling: None,
                    checked_at: "2026-01-01T00:00:00Z".to_string(),
                    error: None,
                },
                format!("http://127.0.0.1:{}/v1", addr.port()),
                Some("test-model"),
            )
            .await;

        let t_flag = timed_out.clone();
        let t_cancel = cancel.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            t_flag.store(true, Ordering::SeqCst);
            t_cancel.cancel();
        });
        let steer_q = Arc::new(Mutex::new(Vec::new()));
        let started = Instant::now();
        engine.invoke(&params, &mut state, &steer_q).await;
        timer.abort();
        server.abort();

        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(state.driver_cancel.is_cancelled());
        let events = sessions.read(&sid).await.unwrap();
        assert!(events.iter().any(|e| matches!(
            e,
            SessionEvent::TurnFailed { code: Some(c), .. } if c == "timeout"
        )));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
