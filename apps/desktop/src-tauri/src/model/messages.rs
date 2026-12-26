use std::collections::HashSet;

use crate::engine::compact::{active_events, estimate_tokens};
use crate::model::client::{ChatMessage, OpenAiToolCall, OpenAiToolCallFn};
use crate::protocol::SessionEvent;

const UNANSWERED: &str = "This call did not run: it was never answered, so it has no result.";
const TRIM_HEAD_CHARS: usize = 320;
const KEEP_RECENT_TOOL_RESULTS: usize = 2;

pub fn messages_from(
    history: &[SessionEvent],
    system: &str,
    viewer_bot_id: Option<&str>,
) -> Vec<ChatMessage> {
    let mut messages = vec![ChatMessage::System {
        content: system.to_string(),
    }];

    let mut pending_reasoning: Option<String> = None;

    for event in active_events(history) {
        match event {
            SessionEvent::UserMessage { text, .. } => {
                if let Some(r) = pending_reasoning.take() {
                    messages.push(ChatMessage::Assistant {
                        content: String::new(),
                        reasoning_content: Some(r),
                        tool_calls: None,
                    });
                }
                messages.push(ChatMessage::User { content: text });
            }
            SessionEvent::UserSteer { text, .. } => {
                if let Some(r) = pending_reasoning.take() {
                    messages.push(ChatMessage::Assistant {
                        content: String::new(),
                        reasoning_content: Some(r),
                        tool_calls: None,
                    });
                }
                messages.push(ChatMessage::User {
                    content: format!("[Follow-up while working]: {text}"),
                });
            }
            SessionEvent::AssistantMessage {
                author,
                bot_id,
                text,
                reasoning,
                ..
            } => {
                let is_teammate = viewer_bot_id.is_some()
                    && bot_id.is_some()
                    && bot_id.as_deref() != viewer_bot_id;
                if is_teammate {
                    if let Some(r) = pending_reasoning.take() {
                        messages.push(ChatMessage::Assistant {
                            content: String::new(),
                            reasoning_content: Some(r),
                            tool_calls: None,
                        });
                    }
                    messages.push(ChatMessage::User {
                        content: format!("[{author}]: {text}"),
                    });
                } else if text.trim().is_empty() {
                    if let Some(r) = reasoning.filter(|s| !s.trim().is_empty()) {
                        pending_reasoning = Some(r);
                    }
                } else {
                    if let Some(r) = pending_reasoning.take() {
                        messages.push(ChatMessage::Assistant {
                            content: String::new(),
                            reasoning_content: Some(r),
                            tool_calls: None,
                        });
                    }
                    messages.push(ChatMessage::Assistant {
                        content: text,
                        reasoning_content: reasoning,
                        tool_calls: None,
                    });
                }
            }
            SessionEvent::ToolCall {
                call_id,
                tool,
                args,
                ..
            } => {
                messages.push(ChatMessage::Assistant {
                    content: String::new(),
                    reasoning_content: pending_reasoning.take(),
                    tool_calls: Some(vec![OpenAiToolCall {
                        id: call_id,
                        kind: "function".to_string(),
                        function: OpenAiToolCallFn {
                            name: tool,
                            arguments: serde_json::to_string(&args).unwrap_or_else(|_| "{}".to_string()),
                        },
                    }]),
                });
            }
            SessionEvent::ToolResult {
                call_id, result, ..
            } => {
                let content = match result {
                    serde_json::Value::String(s) => s,
                    other => serde_json::to_string(&other).unwrap_or_else(|_| other.to_string()),
                };
                messages.push(ChatMessage::Tool {
                    tool_call_id: call_id,
                    content,
                });
            }
            _ => {}
        }
    }

    if let Some(r) = pending_reasoning.take() {
        messages.push(ChatMessage::Assistant {
            content: String::new(),
            reasoning_content: Some(r),
            tool_calls: None,
        });
    }

    without_gaps(messages)
}

fn without_gaps(messages: Vec<ChatMessage>) -> Vec<ChatMessage> {
    let mut guarded = Vec::new();
    let mut open: Option<(Vec<String>, HashSet<String>)> = None;

    let close_open = |open: &mut Option<(Vec<String>, HashSet<String>)>, guarded: &mut Vec<ChatMessage>| {
        if let Some((ids, answered)) = open.take() {
            for id in ids {
                if !answered.contains(&id) {
                    guarded.push(ChatMessage::Tool {
                        tool_call_id: id,
                        content: UNANSWERED.to_string(),
                    });
                }
            }
        }
    };

    for msg in messages {
        if let ChatMessage::Tool { ref tool_call_id, .. } = msg {
            if let Some((ref ids, ref mut answered)) = open {
                if ids.contains(tool_call_id) {
                    answered.insert(tool_call_id.clone());
                }
            }
            guarded.push(msg);
            continue;
        }
        close_open(&mut open, &mut guarded);
        let new_open = if let ChatMessage::Assistant {
            tool_calls: Some(ref calls),
            ..
        } = msg
        {
            Some((
                calls.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
                HashSet::new(),
            ))
        } else {
            None
        };
        guarded.push(msg);
        open = new_open;
    }

    close_open(&mut open, &mut guarded);
    guarded
}

fn msg_tokens(msg: &ChatMessage) -> u64 {
    let chars = match msg {
        ChatMessage::System { content } | ChatMessage::User { content } => content.len(),
        ChatMessage::Tool { content, .. } => content.len(),
        ChatMessage::Assistant {
            content,
            reasoning_content,
            tool_calls,
        } => {
            let mut n = content.len();
            if let Some(r) = reasoning_content {
                n += r.len();
            }
            if let Some(calls) = tool_calls {
                for c in calls {
                    n += c.function.name.len() + c.function.arguments.len();
                }
            }
            n
        }
    };
    (chars as u64).div_ceil(4) + 8
}

pub fn trim_tool_outputs_for_budget(mut messages: Vec<ChatMessage>, max_tokens: u64) -> Vec<ChatMessage> {
    if max_tokens == 0 {
        return messages;
    }
    let mut total: u64 = messages.iter().map(msg_tokens).sum();
    if total <= max_tokens {
        return messages;
    }

    let tool_indices: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter_map(|(i, m)| matches!(m, ChatMessage::Tool { .. }).then_some(i))
        .collect();
    let trim_count = tool_indices.len().saturating_sub(KEEP_RECENT_TOOL_RESULTS);
    for &idx in &tool_indices[..trim_count] {
        if total <= max_tokens {
            break;
        }
        let before = msg_tokens(&messages[idx]);
        if let ChatMessage::Tool { ref mut content, .. } = messages[idx] {
            let len = content.chars().count();
            if len <= TRIM_HEAD_CHARS + 120 {
                continue;
            }
            let head: String = content.chars().take(TRIM_HEAD_CHARS).collect();
            *content = format!(
                "{}\n[earlier tool output trimmed ({len} chars) to fit the context window; re-read if needed]",
                head.trim_end()
            );
            let after = estimate_tokens(content) + 8;
            total = total.saturating_sub(before.saturating_sub(after));
        }
    }
    messages
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn messages_from_folds_reasoning_only_assistant_into_following_tool_call() {
        let history = vec![
            SessionEvent::UserMessage {
                id: "u1".into(),
                session_id: "s".into(),
                at: "t".into(),
                turn_id: "t1".into(),
                text: "Read a.txt".into(),
            },
            SessionEvent::AssistantMessage {
                id: "a1".into(),
                session_id: "s".into(),
                at: "t".into(),
                turn_id: "t1".into(),
                author: "Moss".into(),
                bot_id: Some("moss".into()),
                text: String::new(),
                reasoning: Some("I should call read_file first.".into()),
                reasoning_ms: Some(42),
            },
            SessionEvent::ToolCall {
                id: "c1".into(),
                session_id: "s".into(),
                at: "t".into(),
                turn_id: "t1".into(),
                call_id: "call_1".into(),
                tool: "read_file".into(),
                args: HashMap::new(),
            },
            SessionEvent::ToolResult {
                id: "r1".into(),
                session_id: "s".into(),
                at: "t".into(),
                turn_id: "t1".into(),
                call_id: "call_1".into(),
                tool: "read_file".into(),
                ok: true,
                result: serde_json::json!("contents"),
                synthetic: None,
            },
        ];

        let msgs = messages_from(&history, "sys", Some("moss"));
        assert_eq!(msgs.len(), 4); // system, user, assistant(tool_call+reasoning), tool
        match &msgs[2] {
            ChatMessage::Assistant {
                reasoning_content,
                tool_calls,
                ..
            } => {
                assert_eq!(
                    reasoning_content.as_deref(),
                    Some("I should call read_file first.")
                );
                assert!(tool_calls.is_some());
            }
            _ => panic!("expected assistant tool call message"),
        }
    }
}
