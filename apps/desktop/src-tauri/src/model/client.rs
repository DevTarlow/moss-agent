use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::protocol::Sampling;

const DEFAULT_IDLE_MS: u64 = 90_000;

fn shared_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .redirect(Policy::none())
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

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
    error: Option<Value>,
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
    let client = shared_http_client()?;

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
    let api_key = req.api_key.filter(|s| !s.is_empty());

    let send_once = |payload: &Map<String, Value>| {
        let mut http_req = client.post(&endpoint).json(&Value::Object(payload.clone()));
        if let Some(ref k) = api_key {
            http_req = http_req.bearer_auth(k);
        }
        let cancel = req.cancel.clone();
        let url_label = req.url.clone();
        async move {
            tokio::select! {
                _ = cancel.cancelled() => Ok(None),
                res = tokio::time::timeout(idle_dur, http_req.send()) => match res {
                    Ok(Ok(r)) => Ok(Some(r)),
                    Ok(Err(err)) => {
                        if cancel.is_cancelled() {
                            return Ok(None);
                        }
                        Err(format!(
                            "Nothing answered at {}. Start the model server, or point Settings at the one you are already running. ({err})",
                            url_label
                        ))
                    }
                    Err(_) => Err(format!(
                        "Nothing answered at {}. Start the model server, or point Settings at the one you are already running. (timed out)",
                        url_label
                    )),
                }
            }
        }
    };

    let Some(mut resp) = send_once(&body).await? else {
        return Ok(());
    };

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let lower = text.to_lowercase();
        let rejects_optional = status == 400
            && (body.contains_key("stream_options") || body.contains_key("parallel_tool_calls"))
            && (lower.contains("stream_options")
                || lower.contains("parallel_tool_calls")
                || lower.contains("extra_forbidden")
                || lower.contains("unknown field")
                || lower.contains("unrecognized"));
        if rejects_optional {
            body.remove("stream_options");
            body.remove("parallel_tool_calls");
            let Some(retry_resp) = send_once(&body).await? else {
                return Ok(());
            };
            resp = retry_resp;
        } else {
            let snippet: String = text.chars().take(300).collect();
            return Err(format!("The model server answered {status}: {snippet}"));
        }
    }

    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let snippet: String = text.chars().take(300).collect();
        return Err(format!("The model server answered {status}: {snippet}"));
    }

    let mut stream = resp.bytes_stream();
    let mut raw_buf: Vec<u8> = Vec::new();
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
        raw_buf.extend_from_slice(&bytes);

        while let Some(frame_bytes) = take_sse_frame(&mut raw_buf) {
            let raw = String::from_utf8_lossy(&frame_bytes).replace("\r\n", "\n");
            if let Some(payload) = data_of(&raw) {
                if payload == "[DONE]" {
                    finished = true;
                    break;
                }
                if let Ok(chunk) = serde_json::from_str::<StreamChunk>(&payload) {
                    if let Some(err_val) = chunk.error {
                        let msg = err_val
                            .get("message")
                            .and_then(|v| v.as_str())
                            .map(str::to_string)
                            .unwrap_or_else(|| err_val.to_string());
                        return Err(format!("The model server reported an error: {msg}"));
                    }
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

/// Extracts the next complete SSE event frame delimited by `\n\n` or `\r\n\r\n` directly from
/// raw bytes so multi-byte UTF-8 characters split across TCP chunks are never decoded mid-sequence.
fn take_sse_frame(raw: &mut Vec<u8>) -> Option<Vec<u8>> {
    let mut i = 0;
    while i + 1 < raw.len() {
        if raw[i] == b'\n' && raw[i + 1] == b'\n' {
            let frame = raw[..i].to_vec();
            raw.drain(..i + 2);
            return Some(frame);
        }
        if i + 3 < raw.len()
            && raw[i] == b'\r'
            && raw[i + 1] == b'\n'
            && raw[i + 2] == b'\r'
            && raw[i + 3] == b'\n'
        {
            let frame = raw[..i].to_vec();
            raw.drain(..i + 4);
            return Some(frame);
        }
        i += 1;
    }
    None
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

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn sse_preserves_utf8_split_across_chunks_and_surfaces_midstream_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            // Connection 1: split multi-byte UTF-8 char (🦀 = F0 9F A6 80) across two writes.
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut tmp = [0u8; 4096];
            let _ = sock.read(&mut tmp).await;
            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(header.as_bytes()).await.unwrap();
            let payload = b"data: {\"choices\":[{\"delta\":{\"content\":\"hi \xf0\x9f\xa6\x80!\"}}]}\n\ndata: [DONE]\n\n";
            let split = payload.iter().position(|&b| b == 0x9f).unwrap() + 1;
            for part in [&payload[..split], &payload[split..]] {
                let chunk_hdr = format!("{:x}\r\n", part.len());
                sock.write_all(chunk_hdr.as_bytes()).await.unwrap();
                sock.write_all(part).await.unwrap();
                sock.write_all(b"\r\n").await.unwrap();
                sock.flush().await.unwrap();
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            sock.write_all(b"0\r\n\r\n").await.unwrap();
            drop(sock);

            // Connection 2: mid-stream error payload.
            let (mut sock2, _) = listener.accept().await.unwrap();
            let _ = sock2.read(&mut tmp).await;
            let err_body = "data: {\"error\":{\"message\":\"context exploded\"}}\n\n";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_body}",
                err_body.len()
            );
            sock2.write_all(resp.as_bytes()).await.unwrap();
        });

        let url = format!("http://127.0.0.1:{}/v1", addr.port());
        let mut rx = chat_stream(ChatRequest {
            url: url.clone(),
            model: None,
            api_key: None,
            messages: vec![ChatMessage::User {
                content: "hi".to_string(),
            }],
            tools: Vec::new(),
            sampling: None,
            idle_timeout_ms: Some(5000),
            stream_usage: false,
            cancel: CancellationToken::new(),
        });
        let mut out = String::new();
        while let Some(item) = rx.recv().await {
            if let ChatChunk::Text(t) = item.unwrap() {
                out.push_str(&t);
            }
        }
        assert_eq!(out, "hi 🦀!");

        let mut rx2 = chat_stream(ChatRequest {
            url,
            model: None,
            api_key: None,
            messages: vec![ChatMessage::User {
                content: "err".to_string(),
            }],
            tools: Vec::new(),
            sampling: None,
            idle_timeout_ms: Some(5000),
            stream_usage: false,
            cancel: CancellationToken::new(),
        });
        let mut saw_err = None;
        while let Some(item) = rx2.recv().await {
            if let Err(e) = item {
                saw_err = Some(e);
            }
        }
        assert!(
            saw_err
                .as_deref()
                .unwrap_or("")
                .contains("context exploded"),
            "expected mid-stream error, got {saw_err:?}"
        );
        let _ = server.await;
    }

    #[tokio::test]
    async fn client_retries_without_optional_fields_on_400() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut tmp = [0u8; 8192];
            let (mut s1, _) = listener.accept().await.unwrap();
            let n1 = s1.read(&mut tmp).await.unwrap();
            let req1 = String::from_utf8_lossy(&tmp[..n1]);
            assert!(req1.contains("stream_options"));
            let body1 = "{\"error\":\"unknown field stream_options\"}";
            let r1 = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body1}",
                body1.len()
            );
            s1.write_all(r1.as_bytes()).await.unwrap();
            drop(s1);

            let (mut s2, _) = listener.accept().await.unwrap();
            let n2 = s2.read(&mut tmp).await.unwrap();
            let req2 = String::from_utf8_lossy(&tmp[..n2]);
            assert!(!req2.contains("stream_options"));
            assert!(!req2.contains("parallel_tool_calls"));
            let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n";
            let r2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                sse.len()
            );
            s2.write_all(r2.as_bytes()).await.unwrap();
        });

        let mut rx = chat_stream(ChatRequest {
            url: format!("http://127.0.0.1:{}/v1", addr.port()),
            model: None,
            api_key: None,
            messages: vec![ChatMessage::User {
                content: "hi".to_string(),
            }],
            tools: vec![OpenAiTool {
                kind: "function".to_string(),
                function: OpenAiToolFn {
                    name: "ping".to_string(),
                    description: "ping".to_string(),
                    parameters: serde_json::json!({"type":"object"}),
                },
            }],
            sampling: None,
            idle_timeout_ms: Some(5000),
            stream_usage: true,
            cancel: CancellationToken::new(),
        });
        let mut out = String::new();
        while let Some(item) = rx.recv().await {
            if let ChatChunk::Text(t) = item.unwrap() {
                out.push_str(&t);
            }
        }
        assert_eq!(out, "ok");
        let _ = server.await;
    }
}
