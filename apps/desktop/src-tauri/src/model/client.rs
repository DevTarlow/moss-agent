use std::collections::BTreeMap;
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::protocol::Sampling;

const DEFAULT_IDLE_MS: u64 = 90_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenAiToolCallFn {
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpenAiToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: OpenAiToolCallFn,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenAiToolFn {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenAiTool {
    #[serde(rename = "type")]
    pub kind: String,
    pub function: OpenAiToolFn,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "role")]
pub enum ChatMessage {
    #[serde(rename = "system")]
    System { content: String },
    #[serde(rename = "user")]
    User { content: String },
    #[serde(rename = "assistant")]
    Assistant {
        content: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning_content: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_calls: Option<Vec<OpenAiToolCall>>,
    },
    #[serde(rename = "tool")]
    Tool { tool_call_id: String, content: String },
}

#[derive(Debug, Clone)]
pub enum ChatChunk {
    Text(String),
    Reasoning(String),
    ToolCalls(Vec<OpenAiToolCall>),
    Usage {
        prompt_tokens: u64,
        completion_tokens: u64,
    },
}

pub struct ChatRequest {
    pub url: String,
    pub model: Option<String>,
    pub api_key: Option<String>,
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<OpenAiTool>,
    pub sampling: Option<Sampling>,
    pub idle_timeout_ms: Option<u64>,
    pub stream_usage: bool,
    pub cancel: CancellationToken,
}

#[derive(Deserialize)]
struct StreamDelta {
    content: Option<String>,
    reasoning_content: Option<String>,
    tool_calls: Option<Vec<StreamToolCallDelta>>,
}

#[derive(Deserialize)]
struct StreamToolCallDelta {
    index: Option<usize>,
    id: Option<String>,
    function: Option<StreamToolCallFnDelta>,
}

#[derive(Deserialize)]
struct StreamToolCallFnDelta {
    name: Option<String>,
    arguments: Option<String>,
}

#[derive(Deserialize)]
struct StreamChoice {
    delta: Option<StreamDelta>,
}

#[derive(Deserialize)]
struct StreamUsage {
    prompt_tokens: Option<u64>,
    completion_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct StreamChunk {
    choices: Option<Vec<StreamChoice>>,
    usage: Option<StreamUsage>,
}

pub fn chat_stream(req: ChatRequest) -> mpsc::Receiver<Result<ChatChunk, String>> {
    let (tx, rx) = mpsc::channel(128);
    tokio::spawn(async move {
        if let Err(err) = run_stream(req, &tx).await {
            let _ = tx.send(Err(err)).await;
        }
    });
    rx
}

async fn run_stream(
    req: ChatRequest,
    tx: &mpsc::Sender<Result<ChatChunk, String>>,
) -> Result<(), String> {
    let idle_dur = Duration::from_millis(req.idle_timeout_ms.unwrap_or(DEFAULT_IDLE_MS));
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;

    let mut body = Map::new();
    if let Some(m) = req.model.filter(|s| !s.is_empty()) {
        body.insert("model".to_string(), Value::String(m));
    }
    body.insert(
        "messages".to_string(),
        serde_json::to_value(&req.messages).map_err(|e| e.to_string())?,
    );
    if !req.tools.is_empty() {
        body.insert(
            "tools".to_string(),
            serde_json::to_value(&req.tools).map_err(|e| e.to_string())?,
        );
        body.insert("tool_choice".to_string(), Value::String("auto".to_string()));
        body.insert("parallel_tool_calls".to_string(), Value::Bool(false));
    }
    if let Some(s) = req.sampling {
        if let Some(v) = s.temperature {
            body.insert("temperature".to_string(), serde_json::json!(v));
        }
        if let Some(v) = s.top_p {
            body.insert("top_p".to_string(), serde_json::json!(v));
        }
        if let Some(v) = s.min_p {
            body.insert("min_p".to_string(), serde_json::json!(v));
        }
        if let Some(v) = s.top_k {
            body.insert("top_k".to_string(), serde_json::json!(v));
        }
        if let Some(v) = s.repeat_penalty {
            body.insert("repeat_penalty".to_string(), serde_json::json!(v));
        }
    }
    body.insert("stream".to_string(), Value::Bool(true));
    if req.stream_usage {
        body.insert(
            "stream_options".to_string(),
            serde_json::json!({ "include_usage": true }),
        );
    }

    let endpoint = format!("{}/chat/completions", req.url);
    let mut http_req = client.post(&endpoint).json(&Value::Object(body));
    if let Some(k) = req.api_key.filter(|s| !s.is_empty()) {
        http_req = http_req.bearer_auth(k);
    }

    let resp = tokio::select! {
        _ = req.cancel.cancelled() => return Ok(()),
        res = tokio::time::timeout(idle_dur, http_req.send()) => match res {
            Ok(Ok(r)) => r,
            Ok(Err(err)) => {
                if req.cancel.is_cancelled() {
                    return Ok(());
                }
                return Err(format!(
                    "Nothing answered at {}. Start the model server, or point Settings at the one you are already running. ({err})",
                    req.url
                ));
            }
            Err(_) => {
                return Err(format!(
                    "Nothing answered at {}. Start the model server, or point Settings at the one you are already running. (timed out)",
                    req.url
                ));
            }
        }
    };

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let snippet: String = text.chars().take(300).collect();
        return Err(format!("The model server answered {status}: {snippet}"));
    }

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut calls: BTreeMap<usize, OpenAiToolCall> = BTreeMap::new();
    let mut finished = false;

    while !finished {
        let next = tokio::select! {
            _ = req.cancel.cancelled() => return Ok(()),
            res = tokio::time::timeout(idle_dur, stream.next()) => match res {
                Ok(item) => item,
                Err(_) => return Err("The model server stopped sending before the response finished.".to_string()),
            }
        };

        let Some(chunk_res) = next else {
            break;
        };
        let bytes = chunk_res.map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&bytes);
        buf.push_str(&text.replace("\r\n", "\n"));

        while let Some(boundary) = buf.find("\n\n") {
            let raw = buf[..boundary].to_string();
            buf = buf[boundary + 2..].to_string();
            if let Some(payload) = data_of(&raw) {
                if payload == "[DONE]" {
                    finished = true;
                    break;
                }
                if let Ok(chunk) = serde_json::from_str::<StreamChunk>(&payload) {
                    if let Some(delta) = chunk.choices.as_ref().and_then(|c| c.first()).and_then(|c| c.delta.as_ref()) {
                        if let Some(ref r) = delta.reasoning_content {
                            if !r.is_empty() {
                                let _ = tx.send(Ok(ChatChunk::Reasoning(r.clone()))).await;
                            }
                        }
                        if let Some(ref t) = delta.content {
                            if !t.is_empty() {
                                let _ = tx.send(Ok(ChatChunk::Text(t.clone()))).await;
                            }
                        }
                        if let Some(ref tc_list) = delta.tool_calls {
                            for tc in tc_list {
                                let idx = tc.index.unwrap_or(0);
                                let entry = calls.entry(idx).or_insert_with(|| OpenAiToolCall {
                                    id: String::new(),
                                    kind: "function".to_string(),
                                    function: OpenAiToolCallFn {
                                        name: String::new(),
                                        arguments: String::new(),
                                    },
                                });
                                if let Some(ref id) = tc.id {
                                    if !id.is_empty() {
                                        entry.id = id.clone();
                                    }
                                }
                                if let Some(ref f) = tc.function {
                                    if let Some(ref n) = f.name {
                                        entry.function.name.push_str(n);
                                    }
                                    if let Some(ref a) = f.arguments {
                                        entry.function.arguments.push_str(a);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(usage) = chunk.usage {
                        if let (Some(p), Some(c)) = (usage.prompt_tokens, usage.completion_tokens) {
                            let _ = tx
                                .send(Ok(ChatChunk::Usage {
                                    prompt_tokens: p,
                                    completion_tokens: c,
                                }))
                                .await;
                        }
                    }
                }
            }
        }
    }

    if !calls.is_empty() {
        let list: Vec<OpenAiToolCall> = calls.into_values().collect();
        let _ = tx.send(Ok(ChatChunk::ToolCalls(list))).await;
    }

    Ok(())
}

fn data_of(raw: &str) -> Option<String> {
    let mut parts = Vec::new();
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            parts.push(rest.trim_start());
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n").trim().to_string())
    }
}
