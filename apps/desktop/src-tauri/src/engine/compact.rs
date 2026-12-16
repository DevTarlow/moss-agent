use std::time::Duration;

use reqwest::redirect::Policy;
use serde::Deserialize;

use crate::model::client::{chat_stream, ChatChunk, ChatMessage, ChatRequest};
use crate::protocol::{Sampling, SessionEvent};
use crate::store::endpoint::endpoint_origin;

pub const FALLBACK_WINDOW: u64 = 32_768;
pub const COMPACT_KEEP_EVENTS: usize = 12;
const MAX_RESULT_CHARS: usize = 500;
const MAX_INPUT_CHARS: usize = 120_000;

pub fn estimate_tokens(text: &str) -> u64 {
    (text.chars().count() as u64).div_ceil(4)
}

pub fn reserve_for(window: u64) -> u64 {
    (window / 4).min(8192)
}

#[derive(Deserialize)]
struct TokenizeResp {
    tokens: Option<Vec<serde_json::Value>>,
}

pub async fn count_tokens(url: &str, text: &str, api_key: Option<&str>) -> Option<u64> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(4000))
        .redirect(Policy::none())
        .build()
        .ok()?;
    let origin = endpoint_origin(url).ok()?;
    let candidates = [format!("{origin}/tokenize"), format!("{url}/tokenize")];

    for candidate in candidates {
        let mut req = client
            .post(&candidate)
            .json(&serde_json::json!({ "content": text }));
        if let Some(k) = api_key.filter(|s| !s.is_empty()) {
            req = req.bearer_auth(k);
        }
        if let Ok(resp) = req.send().await {
            if resp.status().is_success() {
                if let Ok(parsed) = resp.json::<TokenizeResp>().await {
                    if let Some(tokens) = parsed.tokens {
                        return Some(tokens.len() as u64);
                    }
                }
            }
        }
    }
    None
}

pub fn active_events(events: &[SessionEvent]) -> Vec<SessionEvent> {
    let mut latest_idx = None;
    let mut covers_through = None;
    for (idx, ev) in events.iter().enumerate() {
        if let SessionEvent::Summary { covers_through: ct, .. } = ev {
            latest_idx = Some(idx);
            covers_through = Some(ct.as_str());
        }
    }
    let Some(cutoff) = latest_idx else {
        return events.to_vec();
    };
    let ct = covers_through.unwrap_or("");
    let covered = events.iter().position(|e| e.id() == ct);
    let from = covered.unwrap_or(cutoff);
    let mut out = vec![events[cutoff].clone()];
    if from + 1 < events.len() {
        out.extend_from_slice(&events[from + 1..]);
    }
    out
}

pub fn summary_of(events: &[SessionEvent]) -> Option<String> {
    for ev in events.iter().rev() {
        if let SessionEvent::Summary { text, .. } = ev {
            return Some(text.clone());
        }
    }
    None
}

pub struct CompactionPlan {
    pub summarise: Vec<SessionEvent>,
    pub covers_through: String,
    pub previous: Option<String>,
}

fn cut_index(events: &[SessionEvent], keep: usize) -> usize {
    let mut index = events.len().saturating_sub(keep);
    while index > 0 {
        let retained = &events[index];
        let previous = &events[index - 1];
        let orphan_result = matches!(retained, SessionEvent::ToolResult { .. })
            && matches!(previous, SessionEvent::ToolCall { .. });
        let orphan_decision = matches!(retained, SessionEvent::ApprovalDecided { .. })
            && matches!(previous, SessionEvent::ApprovalRequested { .. });
        if orphan_result || orphan_decision {
            index -= 1;
            continue;
        }
        break;
    }
    index
}

fn newest_turn_start_in(events: &[SessionEvent]) -> usize {
    for (idx, ev) in events.iter().enumerate().rev() {
        if matches!(ev, SessionEvent::TurnStarted { .. }) {
            return idx;
        }
    }
    0
}

pub fn plan_compaction(events: &[SessionEvent], keep: usize) -> Option<CompactionPlan> {
    let active = active_events(events);
    let previous = active.iter().find_map(|e| match e {
        SessionEvent::Summary { text, .. } => Some(text.clone()),
        _ => None,
    });
    let raw: Vec<SessionEvent> = active
        .into_iter()
        .filter(|e| !matches!(e, SessionEvent::Summary { .. }))
        .collect();
    if raw.len() <= keep {
        return None;
    }
    let index = cut_index(&raw, keep).min(newest_turn_start_in(&raw));
    if index == 0 {
        return None;
    }
    let summarise = raw[..index].to_vec();
    let last = summarise.last()?;
    Some(CompactionPlan {
        covers_through: last.id().to_string(),
        summarise,
        previous,
    })
}

fn cap(value: &str) -> String {
    if value.chars().count() > MAX_RESULT_CHARS {
        let head: String = value.chars().take(MAX_RESULT_CHARS).collect();
        format!("{head}…")
    } else {
        value.to_string()
    }
}

pub fn render_for_summary(events: &[SessionEvent]) -> String {
    let mut blocks = Vec::new();
    for ev in events {
        let rendered = match ev {
            SessionEvent::UserMessage { text, .. } => format!("user: {text}"),
            SessionEvent::AssistantMessage { text, .. } => format!("assistant: {text}"),
            SessionEvent::ToolCall { tool, args, .. } => {
                let s = serde_json::to_string(args).unwrap_or_default();
                format!("→ {tool} {}", cap(&s))
            }
            SessionEvent::ToolResult { result, .. } => {
                let s = match result {
                    serde_json::Value::String(st) => st.clone(),
                    other => serde_json::to_string(other).unwrap_or_default(),
                };
                format!("← {}", cap(&s))
            }
            SessionEvent::ApprovalDecided { confirmed, .. } => {
                if *confirmed {
                    "→ the person approved that call".to_string()
                } else {
                    "→ the person declined that call".to_string()
                }
            }
            SessionEvent::TurnFailed { message, .. } => format!("(the turn failed: {message})"),
            _ => String::new(),
        };
        if !rendered.is_empty() {
            blocks.push(rendered);
        }
    }
    let joined = blocks.join("\n\n");
    if joined.chars().count() <= MAX_INPUT_CHARS {
        return joined;
    }
    let tail: String = joined
        .chars()
        .rev()
        .take(MAX_INPUT_CHARS)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    format!("[the earliest part was left out because of its length]\n\n{tail}")
}

pub fn summary_prompt(rendered: &str, previous: Option<&str>) -> String {
    let mut parts = vec![
        "Below is part of a conversation between a user and a desktop assistant that you are going to continue. Write the summary that will replace those messages.".to_string(),
        String::new(),
        "Keep: what the user asked for and what was decided; the files, paths and commands that matter; what was changed and how; and anything still open. Drop: detail that is finished, and any account of the assistant’s reasoning.".to_string(),
        String::new(),
        "Write plain prose, in the third person, addressed to nobody. Do not greet, do not explain what you are doing, and do not open with a line about summarising — the first sentence is the summary.".to_string(),
    ];
    if let Some(prev) = previous {
        parts.push(String::new());
        parts.push("Summary of the conversation so far, from an earlier compaction:".to_string());
        parts.push(prev.to_string());
    }
    parts.push(String::new());
    parts.push(rendered.to_string());
    parts.join("\n")
}

pub async fn measure_context_over(
    events: &[SessionEvent],
    url: &str,
    window: Option<u64>,
    api_key: Option<&str>,
) -> bool {
    let win = window.unwrap_or(FALLBACK_WINDOW);
    let reserve = reserve_for(win);
    let rendered = render_for_summary(&active_events(events));
    let estimate = estimate_tokens(&rendered);
    let worth_counting = estimate > (win.saturating_sub(reserve)) / 2;
    let counted = if worth_counting {
        count_tokens(url, &rendered, api_key).await
    } else {
        None
    };
    let used = counted.unwrap_or(estimate);
    used > win.saturating_sub(reserve)
}

pub struct SummaryOutcome {
    pub text: String,
    pub covers_through: String,
    pub replaced: u64,
}

pub async fn summarise(
    history: &[SessionEvent],
    url: &str,
    model: Option<String>,
    api_key: Option<String>,
    sampling: Option<Sampling>,
) -> Option<SummaryOutcome> {
    let plan = plan_compaction(history, COMPACT_KEEP_EVENTS)?;
    let rendered = render_for_summary(&plan.summarise);
    let prompt = summary_prompt(&rendered, plan.previous.as_deref());
    let cancel = tokio_util::sync::CancellationToken::new();
    let mut rx = chat_stream(ChatRequest {
        url: url.to_string(),
        model,
        api_key,
        messages: vec![ChatMessage::User { content: prompt }],
        tools: Vec::new(),
        sampling,
        idle_timeout_ms: Some(120_000),
        stream_usage: false,
        cancel,
    });
    let mut text = String::new();
    while let Some(item) = rx.recv().await {
        if let Ok(ChatChunk::Text(t)) = item {
            text.push_str(&t);
        }
    }
    let trimmed = text.trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    Some(SummaryOutcome {
        text: trimmed,
        covers_through: plan.covers_through,
        replaced: plan.summarise.len() as u64,
    })
}
