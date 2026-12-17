use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const CORE_VERSION: &str = "0.2.0";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnMode {
    Normal,
    Plan,
}

impl Default for TurnMode {
    fn default() -> Self {
        Self::Normal
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionKind {
    Direct,
    Room,
    Delegation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HandoffStatus {
    Completed,
    Waiting,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnOutcome {
    pub steps: u64,
    pub tool_calls: u64,
    pub tool_errors: u64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GatePreview {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum SessionEvent {
    #[serde(rename = "session.created", rename_all = "camelCase")]
    SessionCreated {
        id: String,
        session_id: String,
        at: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        space_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        bot_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        kind: Option<SessionKind>,
        #[serde(skip_serializing_if = "Option::is_none")]
        member_bot_ids: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        lead_bot_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_call_id: Option<String>,
    },
    #[serde(rename = "summary", rename_all = "camelCase")]
    Summary {
        id: String,
        session_id: String,
        at: String,
        text: String,
        covers_through: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        replaced: Option<u64>,
    },
    #[serde(rename = "session.renamed", rename_all = "camelCase")]
    SessionRenamed {
        id: String,
        session_id: String,
        at: String,
        title: String,
    },
    #[serde(rename = "session.archived", rename_all = "camelCase")]
    SessionArchived {
        id: String,
        session_id: String,
        at: String,
        archived: bool,
    },
    #[serde(rename = "user.message", rename_all = "camelCase")]
    UserMessage {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        text: String,
    },
    #[serde(rename = "user.steer", rename_all = "camelCase")]
    UserSteer {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        text: String,
    },
    #[serde(rename = "turn.started", rename_all = "camelCase")]
    TurnStarted {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        agent_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        bot_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<TurnMode>,
    },
    #[serde(rename = "assistant.message", rename_all = "camelCase")]
    AssistantMessage {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        author: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        bot_id: Option<String>,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning_ms: Option<u64>,
    },
    #[serde(rename = "tool.call", rename_all = "camelCase")]
    ToolCall {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        call_id: String,
        tool: String,
        args: HashMap<String, Value>,
    },
    #[serde(rename = "tool.result", rename_all = "camelCase")]
    ToolResult {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        call_id: String,
        tool: String,
        ok: bool,
        result: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        synthetic: Option<bool>,
    },
    #[serde(rename = "approval.requested", rename_all = "camelCase")]
    ApprovalRequested {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        call_id: String,
        tool: String,
        args: HashMap<String, Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        hint: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        preview: Option<GatePreview>,
    },
    #[serde(rename = "approval.decided", rename_all = "camelCase")]
    ApprovalDecided {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        call_id: String,
        confirmed: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        synthetic: Option<bool>,
    },
    #[serde(rename = "checkpoint.created", rename_all = "camelCase")]
    CheckpointCreated {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        checkpoint_id: String,
        call_id: String,
        tool: String,
        paths: Vec<String>,
    },
    #[serde(rename = "checkpoint.reverted", rename_all = "camelCase")]
    CheckpointReverted {
        id: String,
        session_id: String,
        at: String,
        checkpoint_id: String,
        paths: Vec<String>,
    },
    #[serde(rename = "question.requested", rename_all = "camelCase")]
    QuestionRequested {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        call_id: String,
        question: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        options: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        allow_freeform: Option<bool>,
    },
    #[serde(rename = "question.answered", rename_all = "camelCase")]
    QuestionAnswered {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        call_id: String,
        answer: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        synthetic: Option<bool>,
    },
    #[serde(rename = "bot.handoff", rename_all = "camelCase")]
    BotHandoff {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        call_id: String,
        from_bot_id: String,
        to_bot_id: String,
        to_bot_name: String,
        child_session_id: String,
        task: String,
        status: HandoffStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
    },
    #[serde(rename = "turn.completed", rename_all = "camelCase")]
    TurnCompleted {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        outcome: Option<TurnOutcome>,
    },
    #[serde(rename = "turn.failed", rename_all = "camelCase")]
    TurnFailed {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        outcome: Option<TurnOutcome>,
    },
    #[serde(rename = "turn.aborted", rename_all = "camelCase")]
    TurnAborted {
        id: String,
        session_id: String,
        at: String,
        turn_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        outcome: Option<TurnOutcome>,
    },
}

impl SessionEvent {
    pub fn id(&self) -> &str {
        match self {
            Self::SessionCreated { id, .. }
            | Self::Summary { id, .. }
            | Self::SessionRenamed { id, .. }
            | Self::SessionArchived { id, .. }
            | Self::UserMessage { id, .. }
            | Self::UserSteer { id, .. }
            | Self::TurnStarted { id, .. }
            | Self::AssistantMessage { id, .. }
            | Self::ToolCall { id, .. }
            | Self::ToolResult { id, .. }
            | Self::ApprovalRequested { id, .. }
            | Self::ApprovalDecided { id, .. }
            | Self::CheckpointCreated { id, .. }
            | Self::CheckpointReverted { id, .. }
            | Self::QuestionRequested { id, .. }
            | Self::QuestionAnswered { id, .. }
            | Self::BotHandoff { id, .. }
            | Self::TurnCompleted { id, .. }
            | Self::TurnFailed { id, .. }
            | Self::TurnAborted { id, .. } => id,
        }
    }

    pub fn session_id(&self) -> &str {
        match self {
            Self::SessionCreated { session_id, .. }
            | Self::Summary { session_id, .. }
            | Self::SessionRenamed { session_id, .. }
            | Self::SessionArchived { session_id, .. }
            | Self::UserMessage { session_id, .. }
            | Self::UserSteer { session_id, .. }
            | Self::TurnStarted { session_id, .. }
            | Self::AssistantMessage { session_id, .. }
            | Self::ToolCall { session_id, .. }
            | Self::ToolResult { session_id, .. }
            | Self::ApprovalRequested { session_id, .. }
            | Self::ApprovalDecided { session_id, .. }
            | Self::CheckpointCreated { session_id, .. }
            | Self::CheckpointReverted { session_id, .. }
            | Self::QuestionRequested { session_id, .. }
            | Self::QuestionAnswered { session_id, .. }
            | Self::BotHandoff { session_id, .. }
            | Self::TurnCompleted { session_id, .. }
            | Self::TurnFailed { session_id, .. }
            | Self::TurnAborted { session_id, .. } => session_id,
        }
    }

    pub fn at(&self) -> &str {
        match self {
            Self::SessionCreated { at, .. }
            | Self::Summary { at, .. }
            | Self::SessionRenamed { at, .. }
            | Self::SessionArchived { at, .. }
            | Self::UserMessage { at, .. }
            | Self::UserSteer { at, .. }
            | Self::TurnStarted { at, .. }
            | Self::AssistantMessage { at, .. }
            | Self::ToolCall { at, .. }
            | Self::ToolResult { at, .. }
            | Self::ApprovalRequested { at, .. }
            | Self::ApprovalDecided { at, .. }
            | Self::CheckpointCreated { at, .. }
            | Self::CheckpointReverted { at, .. }
            | Self::QuestionRequested { at, .. }
            | Self::QuestionAnswered { at, .. }
            | Self::BotHandoff { at, .. }
            | Self::TurnCompleted { at, .. }
            | Self::TurnFailed { at, .. }
            | Self::TurnAborted { at, .. } => at,
        }
    }

    pub fn turn_id(&self) -> Option<&str> {
        match self {
            Self::UserMessage { turn_id, .. }
            | Self::UserSteer { turn_id, .. }
            | Self::TurnStarted { turn_id, .. }
            | Self::AssistantMessage { turn_id, .. }
            | Self::ToolCall { turn_id, .. }
            | Self::ToolResult { turn_id, .. }
            | Self::ApprovalRequested { turn_id, .. }
            | Self::ApprovalDecided { turn_id, .. }
            | Self::CheckpointCreated { turn_id, .. }
            | Self::QuestionRequested { turn_id, .. }
            | Self::QuestionAnswered { turn_id, .. }
            | Self::BotHandoff { turn_id, .. }
            | Self::TurnCompleted { turn_id, .. }
            | Self::TurnFailed { turn_id, .. }
            | Self::TurnAborted { turn_id, .. } => Some(turn_id),
            Self::SessionCreated { .. }
            | Self::Summary { .. }
            | Self::SessionRenamed { .. }
            | Self::SessionArchived { .. }
            | Self::CheckpointReverted { .. } => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingGate {
    pub call_id: String,
    pub tool: String,
    pub args: HashMap<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<GatePreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionRequestedView {
    pub id: String,
    pub session_id: String,
    pub at: String,
    pub turn_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub call_id: String,
    pub question: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_freeform: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTranscript {
    pub session_id: String,
    pub events: Vec<SessionEvent>,
    pub pending_gates: Vec<PendingGate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_questions: Option<Vec<QuestionRequestedView>>,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<SessionKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_bot_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lead_bot_id: Option<String>,
    pub message_count: usize,
    pub updated_at: String,
    pub archived: bool,
    pub running: bool,
    pub waiting: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub session_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    pub snippet: String,
    pub at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub core_version: String,
    pub model_url: String,
    pub data_dir: String,
    pub scripted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adoption: Option<AdoptionReport>,
}

/// What the one-time takeover of a previous install did, carried to the window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum AdoptionReport {
    #[serde(rename = "copied", rename_all = "camelCase")]
    Copied { from: String, entries: Vec<String> },
    #[serde(rename = "left")]
    Left { reason: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceSummary {
    pub id: String,
    pub name: String,
    pub path: String,
    pub exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpacesInfo {
    pub spaces: Vec<SpaceSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTreeEntry {
    pub name: String,
    pub dir: bool,
    pub link: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTree {
    pub path: String,
    pub entries: Vec<SpaceTreeEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    pub path: String,
    pub text: String,
    pub bytes: u64,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PaneSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rail_width: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspector_width: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rail_collapsed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspector_collapsed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BudgetSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_steps: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_calls: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceSettings {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointConfig {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_concurrent: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampling_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPreference {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<HashMap<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelBinding {
    pub id: String,
    pub channel_type: String,
    pub target_kind: String,
    pub target_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    pub allowed_sender_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_channel_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub version: u32,
    pub model_url: String,
    pub spaces: Vec<SpaceSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampling_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budgets: Option<BudgetSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugins: Option<HashMap<String, PluginPreference>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoints: Option<Vec<EndpointConfig>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_endpoint_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<Vec<ChannelBinding>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<ThemeMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub panes: Option<PaneSettings>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingDefaults {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_p: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub url: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampling: Option<SamplingDefaults>,
    pub checked_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sampling {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub top_k: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repeat_penalty: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplingModeInfo {
    pub label: String,
    pub note: String,
    pub sampling: Sampling,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelServerInfo {
    pub command: String,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProfile {
    pub id: String,
    pub label: String,
    #[serde(rename = "match")]
    pub match_fragments: Vec<String>,
    pub default_mode: String,
    pub modes: HashMap<String, SamplingModeInfo>,
    pub server: ModelServerInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupCheck {
    pub id: String,
    pub owner: String,
    pub state: String,
    pub title: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceServer {
    pub label: String,
    pub command: String,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupReport {
    pub checks: Vec<SetupCheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<ModelProfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<SamplingModeInfo>,
    pub read_limit: u64,
    pub start: ReferenceServer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSummary {
    pub name: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub origin: String,
    pub enabled: bool,
    pub approved: bool,
    pub modified: bool,
    pub requires_approval: bool,
    pub state: String,
    pub tools: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAdapterStatus {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempts: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAdapterInfo {
    #[serde(rename = "type")]
    pub adapter_type: String,
    pub label: String,
    pub plugin_name: String,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ChannelAdapterStatus>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BotAccentColor {
    Moss,
    Sky,
    Amber,
    Rose,
    Violet,
    Teal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PermissionPreset {
    #[serde(rename = "read-only")]
    ReadOnly,
    #[serde(rename = "ask-writes")]
    AskWrites,
    #[serde(rename = "workspace-auto")]
    WorkspaceAuto,
}

impl Default for PermissionPreset {
    fn default() -> Self {
        Self::AskWrites
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAvatar {
    pub glyph: String,
    pub color: BotAccentColor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotProfile {
    pub id: String,
    pub name: String,
    pub role: String,
    pub avatar: BotAvatar,
    pub instructions: String,
    pub is_main: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_space_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampling_mode: Option<String>,
    pub permission_preset: PermissionPreset,
    pub enabled_plugins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budgets: Option<BudgetSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotTemplate {
    pub id: String,
    pub name: String,
    pub role: String,
    pub avatar: BotAvatar,
    pub instructions: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampling_mode: Option<String>,
    pub permission_preset: PermissionPreset,
    pub enabled_plugins: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomInfo {
    pub session_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    pub member_bot_ids: Vec<String>,
    pub lead_bot_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drifted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum AgentUiEvent {
    #[serde(rename = "app.status")]
    AppStatus { text: String },
    #[serde(rename = "app.command")]
    AppCommand { command: String },
    #[serde(rename = "session.changed", rename_all = "camelCase")]
    SessionChanged { session_id: String },
    #[serde(rename = "session.opened", rename_all = "camelCase")]
    SessionOpened { session_id: String },
    #[serde(rename = "turn.delta", rename_all = "camelCase")]
    TurnDelta {
        session_id: String,
        channel: String,
        text: String,
    },
    #[serde(rename = "turn.event", rename_all = "camelCase")]
    TurnEvent {
        session_id: String,
        event: SessionEvent,
    },
}

pub fn newest_turn_id(events: &[SessionEvent]) -> Option<&str> {
    for ev in events.iter().rev() {
        if let SessionEvent::TurnStarted { turn_id, .. } = ev {
            return Some(turn_id.as_str());
        }
    }
    for ev in events.iter().rev() {
        if let Some(tid) = ev.turn_id() {
            return Some(tid);
        }
    }
    None
}

pub fn newest_turn_events(events: &[SessionEvent]) -> Vec<&SessionEvent> {
    let Some(tid) = newest_turn_id(events) else {
        return Vec::new();
    };
    events
        .iter()
        .filter(|e| e.turn_id() == Some(tid))
        .collect()
}

pub fn space_of(events: &[SessionEvent]) -> Option<&str> {
    for ev in events {
        if let SessionEvent::SessionCreated { space_id, .. } = ev {
            return space_id.as_deref();
        }
    }
    None
}

pub fn bot_of(events: &[SessionEvent]) -> Option<&str> {
    for ev in events {
        if let SessionEvent::SessionCreated { bot_id, .. } = ev {
            return bot_id.as_deref();
        }
    }
    None
}

pub fn turn_mode_of(events: &[SessionEvent]) -> TurnMode {
    for ev in events.iter().rev() {
        if let SessionEvent::TurnStarted { mode, .. } = ev {
            return mode.unwrap_or(TurnMode::Normal);
        }
    }
    TurnMode::Normal
}

pub fn pending_gates_in(events: &[SessionEvent]) -> Vec<PendingGate> {
    let turn = newest_turn_events(events);
    let mut decided = std::collections::HashSet::new();
    let mut answered = std::collections::HashSet::new();
    for ev in &turn {
        match ev {
            SessionEvent::ApprovalDecided { call_id, .. } => {
                decided.insert(call_id.as_str());
            }
            SessionEvent::ToolResult { call_id, .. } => {
                answered.insert(call_id.as_str());
            }
            _ => {}
        }
    }
    let mut gates = Vec::new();
    for ev in turn {
        if let SessionEvent::ApprovalRequested {
            call_id,
            tool,
            args,
            hint,
            preview,
            ..
        } = ev
        {
            if !decided.contains(call_id.as_str()) && !answered.contains(call_id.as_str()) {
                gates.push(PendingGate {
                    call_id: call_id.clone(),
                    tool: tool.clone(),
                    args: args.clone(),
                    hint: hint.clone(),
                    preview: preview.clone(),
                });
            }
        }
    }
    gates
}

pub fn decisions_in(events: &[SessionEvent]) -> Vec<(String, bool)> {
    let mut out = HashMap::new();
    for ev in newest_turn_events(events) {
        if let SessionEvent::ApprovalDecided {
            call_id, confirmed, ..
        } = ev
        {
            out.insert(call_id.clone(), *confirmed);
        }
    }
    out.into_iter().collect()
}

pub fn round_decided(events: &[SessionEvent]) -> bool {
    let turn = newest_turn_events(events);
    let mut requested = Vec::new();
    let mut decided = std::collections::HashSet::new();
    for ev in &turn {
        match ev {
            SessionEvent::ApprovalRequested { call_id, .. } => requested.push(call_id.as_str()),
            SessionEvent::ApprovalDecided { call_id, .. } => {
                decided.insert(call_id.as_str());
            }
            SessionEvent::TurnCompleted { .. }
            | SessionEvent::TurnFailed { .. }
            | SessionEvent::TurnAborted { .. } => return false,
            _ => {}
        }
    }
    if requested.is_empty() {
        return false;
    }
    requested.iter().all(|id| decided.contains(id))
}

pub fn pending_questions_in(events: &[SessionEvent]) -> Vec<QuestionRequestedView> {
    let turn = newest_turn_events(events);
    let mut answered = std::collections::HashSet::new();
    for ev in &turn {
        match ev {
            SessionEvent::QuestionAnswered { call_id, .. }
            | SessionEvent::ToolResult { call_id, .. } => {
                answered.insert(call_id.as_str());
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    for ev in turn {
        if let SessionEvent::QuestionRequested {
            id,
            session_id,
            at,
            turn_id,
            call_id,
            question,
            options,
            allow_freeform,
        } = ev
        {
            if !answered.contains(call_id.as_str()) {
                out.push(QuestionRequestedView {
                    id: id.clone(),
                    session_id: session_id.clone(),
                    at: at.clone(),
                    turn_id: turn_id.clone(),
                    kind: "question.requested".to_string(),
                    call_id: call_id.clone(),
                    question: question.clone(),
                    options: options.clone(),
                    allow_freeform: *allow_freeform,
                });
            }
        }
    }
    out
}

pub fn unanswered_calls_in(events: &[SessionEvent]) -> Vec<(String, String)> {
    let turn = newest_turn_events(events);
    let mut answered = std::collections::HashSet::new();
    for ev in &turn {
        if let SessionEvent::ToolResult { call_id, .. } = ev {
            answered.insert(call_id.as_str());
        }
    }
    let mut out = Vec::new();
    for ev in turn {
        if let SessionEvent::ToolCall { call_id, tool, .. } = ev {
            if !answered.contains(call_id.as_str()) {
                out.push((call_id.clone(), tool.clone()));
            }
        }
    }
    out
}

pub fn interrupted_turn_in(events: &[SessionEvent]) -> Option<String> {
    let turn = newest_turn_events(events);
    let mut turn_id = None;
    for ev in &turn {
        match ev {
            SessionEvent::TurnStarted { turn_id: tid, .. } => {
                turn_id = Some(tid.clone());
            }
            SessionEvent::TurnCompleted { .. }
            | SessionEvent::TurnFailed { .. }
            | SessionEvent::TurnAborted { .. } => return None,
            _ => {}
        }
    }
    let tid = turn_id?;
    if !pending_gates_in(events).is_empty() || !pending_questions_in(events).is_empty() {
        return None;
    }
    Some(tid)
}
