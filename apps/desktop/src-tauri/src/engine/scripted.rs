use std::collections::HashMap;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::protocol::GatePreview;

#[derive(Debug, Clone)]
pub enum DriverEvent {
    Step,
    Text { text: String, partial: bool },
    Reasoning { text: String, partial: bool },
    Message { text: String, reasoning: Option<String> },
    ReasoningMessage { reasoning: String },
    ToolCall { call_id: String, tool: String, args: HashMap<String, Value> },
    ToolResult { call_id: String, tool: String, ok: bool, result: Value },
    ApprovalRequest {
        call_id: String,
        tool: String,
        args: HashMap<String, Value>,
        hint: Option<String>,
        preview: Option<GatePreview>,
    },
    QuestionRequest {
        call_id: String,
        question: String,
        options: Option<Vec<String>>,
        allow_freeform: Option<bool>,
    },
    CheckpointCreated {
        checkpoint_id: String,
        call_id: String,
        tool: String,
        paths: Vec<String>,
    },
    UserSteer { text: String },
    Error { message: String, code: Option<String> },
    Done,
}

const THOUGHT: &str = "They asked about the file. Read it first, then say what the second line is rather than guessing at it.";
const MARKDOWN_ANSWER: &str = "## What the file holds\nThe **lyrics** are on the band\u{2019}s own site, saved to `your-love-is-king-lyrics.txt`.\n\n- the song is by **Sade**\n- it appears on *Diamond Life*\n  - released in January 1984\n- the words are *not* on a lyrics farm\n\n| Item | Value |\n| --- | ---: |\n| Lines | 34 |\n| Source | [sade.com](https://www.sade.com/lyrics/your-love-is-king) |\n\n```ts\nconst lines = 34;\n```";

fn chunks(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    chars.chunks(6).map(|c| c.iter().collect()).collect()
}

async fn emit_thought(tx: &mpsc::Sender<DriverEvent>, cancel: &CancellationToken) {
    for c in chunks(THOUGHT) {
        if cancel.is_cancelled() {
            return;
        }
        let _ = tx.send(DriverEvent::Reasoning { text: c, partial: true }).await;
        tokio::time::sleep(Duration::from_millis(6)).await;
    }
}

pub async fn run_scripted(
    text: String,
    tx: mpsc::Sender<DriverEvent>,
    cancel: CancellationToken,
) {
    let _ = tx.send(DriverEvent::Step).await;
    emit_thought(&tx, &cancel).await;

    let opening = "Let me look at that.".to_string();
    for c in chunks(&opening) {
        if cancel.is_cancelled() {
            return;
        }
        let _ = tx.send(DriverEvent::Text { text: c, partial: true }).await;
        tokio::time::sleep(Duration::from_millis(6)).await;
    }
    let _ = tx
        .send(DriverEvent::Message {
            text: opening,
            reasoning: Some(THOUGHT.to_string()),
        })
        .await;

    let lower = text.to_lowercase();
    if lower.contains("markdown") {
        let _ = tx
            .send(DriverEvent::Message {
                text: MARKDOWN_ANSWER.to_string(),
                reasoning: Some(THOUGHT.to_string()),
            })
            .await;
        let _ = tx.send(DriverEvent::Done).await;
        return;
    }

    if lower.contains("fail") {
        let _ = tx
            .send(DriverEvent::Error {
                message: "The model server stopped answering halfway through.".to_string(),
                code: Some("model".to_string()),
            })
            .await;
        return;
    }

    if lower.contains("delete") {
        let call_id = "call_delete_1".to_string();
        let mut args = HashMap::new();
        args.insert("path".to_string(), Value::String("notes.txt".to_string()));
        let _ = tx
            .send(DriverEvent::ToolCall {
                call_id: call_id.clone(),
                tool: "delete_file".to_string(),
                args: args.clone(),
            })
            .await;
        let _ = tx
            .send(DriverEvent::ApprovalRequest {
                call_id,
                tool: "delete_file".to_string(),
                args,
                hint: Some("This removes notes.txt for good; there is no bin to get it back from.".to_string()),
                preview: Some(GatePreview {
                    before_label: Some("you have now".to_string()),
                    before: Some("line one\nline two".to_string()),
                    after_label: None,
                    after: None,
                    note: Some("18 bytes".to_string()),
                }),
            })
            .await;
        return;
    }

    let mut read_args = HashMap::new();
    read_args.insert("path".to_string(), Value::String("notes.txt".to_string()));
    let _ = tx
        .send(DriverEvent::ToolCall {
            call_id: "call_read_1".to_string(),
            tool: "read_file".to_string(),
            args: read_args,
        })
        .await;
    let _ = tx
        .send(DriverEvent::ToolResult {
            call_id: "call_read_1".to_string(),
            tool: "read_file".to_string(),
            ok: true,
            result: Value::String("line one\nline two".to_string()),
        })
        .await;

    emit_thought(&tx, &cancel).await;
    let answer = "It has two lines; the second one says \"line two\".".to_string();
    for c in chunks(&answer) {
        if cancel.is_cancelled() {
            return;
        }
        let _ = tx.send(DriverEvent::Text { text: c, partial: true }).await;
        tokio::time::sleep(Duration::from_millis(6)).await;
    }
    let _ = tx
        .send(DriverEvent::Message {
            text: answer,
            reasoning: Some(THOUGHT.to_string()),
        })
        .await;
    let _ = tx.send(DriverEvent::Done).await;
}

pub async fn resume_scripted(
    decisions: Vec<(String, bool)>,
    tx: mpsc::Sender<DriverEvent>,
    cancel: CancellationToken,
) {
    let _ = tx.send(DriverEvent::Step).await;
    for (call_id, confirmed) in &decisions {
        let _ = tx
            .send(DriverEvent::ToolResult {
                call_id: call_id.clone(),
                tool: "delete_file".to_string(),
                ok: *confirmed,
                result: Value::String(if *confirmed {
                    "Deleted notes.txt.".to_string()
                } else {
                    "The person declined. The file is still there.".to_string()
                }),
            })
            .await;
    }
    let declined = decisions.iter().any(|(_, c)| !c);
    let answer = if declined {
        "Fair enough — I left the file alone.".to_string()
    } else {
        "Done: it is gone.".to_string()
    };
    emit_thought(&tx, &cancel).await;
    for c in chunks(&answer) {
        if cancel.is_cancelled() {
            return;
        }
        let _ = tx.send(DriverEvent::Text { text: c, partial: true }).await;
        tokio::time::sleep(Duration::from_millis(6)).await;
    }
    let _ = tx
        .send(DriverEvent::Message {
            text: answer,
            reasoning: Some(THOUGHT.to_string()),
        })
        .await;
    let _ = tx.send(DriverEvent::Done).await;
}
