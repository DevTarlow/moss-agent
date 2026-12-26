//! One copy of the harness both test files drive: a throwaway install, a mock model
//! server that answers with the replies a test queues, and one temporary folder per fixture.
//!
//! Shared rather than copied because a second copy of a mock server is a second set of
//! framing bugs, and the tests that matter here are about what the app does with a model's
//! replies rather than about the replies themselves.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use moss_agent_lib::engine::team::TeamOrchestrator;
use moss_agent_lib::engine::turn::TurnEngine;
use moss_agent_lib::model::probe::ProbeCache;
use moss_agent_lib::model::scheduler::EndpointScheduler;
use moss_agent_lib::plugins::PluginHost;
use moss_agent_lib::protocol::AgentUiEvent;
use moss_agent_lib::store::bots::BotStore;
use moss_agent_lib::store::checkpoints::CheckpointStore;
use moss_agent_lib::store::memory::MemoryStore;
use moss_agent_lib::store::secrets::SecretVault;
use moss_agent_lib::store::sessions::FileSessionStore;
use moss_agent_lib::store::settings::SettingsStore;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("moss-e2e-{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Harness {
    pub settings: Arc<SettingsStore>,
    pub sessions: Arc<FileSessionStore>,
    pub memory: Arc<MemoryStore>,
    pub bots: Arc<BotStore>,
    pub checkpoints: Arc<CheckpointStore>,
    pub team: Arc<TeamOrchestrator>,
    pub plugins: Arc<PluginHost>,
    pub engine: Arc<TurnEngine>,
    pub events: Arc<StdMutex<Vec<AgentUiEvent>>>,
}

impl Harness {
    pub async fn new(data_dir: &Path, scripted: bool) -> Self {
        let events = Arc::new(StdMutex::new(Vec::new()));
        let events_sink = events.clone();
        let emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync> = Arc::new(move |ev| {
            events_sink
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(ev);
        });

        let settings = Arc::new(SettingsStore::new(data_dir.to_path_buf()));
        let sessions = Arc::new(FileSessionStore::new(data_dir.join("sessions")));
        let memory = Arc::new(MemoryStore::new(data_dir.to_path_buf()));
        let bots = Arc::new(BotStore::new(data_dir.join("bots")));
        let checkpoints = Arc::new(CheckpointStore::new(data_dir.join("checkpoints")));
        let secrets = Arc::new(SecretVault::new());
        let probe_cache = Arc::new(ProbeCache::new());
        let scheduler = Arc::new(EndpointScheduler::new(1));
        let team = Arc::new(TeamOrchestrator::new(
            sessions.clone(),
            bots.clone(),
            data_dir.join("rooms"),
            data_dir.join("bots"),
            emit.clone(),
        ));
        let plugins = Arc::new(PluginHost::new(
            data_dir.join("plugins"),
            settings.clone(),
            bots.clone(),
            team.clone(),
            secrets.clone(),
        ));
        let engine = Arc::new(TurnEngine::new(
            sessions.clone(),
            settings.clone(),
            memory.clone(),
            bots.clone(),
            checkpoints.clone(),
            secrets,
            probe_cache,
            scheduler,
            plugins.clone(),
            team.clone(),
            scripted,
            emit,
        ));
        team.attach_engine(Arc::downgrade(&engine));
        plugins.reconcile(false).await;

        Self {
            settings,
            sessions,
            memory,
            bots,
            checkpoints,
            team,
            plugins,
            engine,
            events,
        }
    }
}

#[derive(Clone)]
pub enum MockReply {
    Message {
        reasoning: Option<String>,
        content: String,
    },
    ToolCalls {
        reasoning: Option<String>,
        calls: Vec<(String, String, Value)>,
    },
}

pub struct MockServer {
    pub base_url: String,
    pub recorded_requests: Arc<Mutex<Vec<Value>>>,
    pub queue: Arc<Mutex<VecDeque<MockReply>>>,
    _task: tokio::task::JoinHandle<()>,
}

impl MockServer {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock server");
        let addr = listener.local_addr().expect("local addr");
        let recorded_requests = Arc::new(Mutex::new(Vec::new()));
        let queue = Arc::new(Mutex::new(VecDeque::new()));

        let req_store = recorded_requests.clone();
        let queue_store = queue.clone();

        let task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let req_store = req_store.clone();
                let queue_store = queue_store.clone();
                tokio::spawn(async move {
                    let Some((method, path, body)) = read_http_request(&mut socket).await else {
                        return;
                    };

                    if method == "GET" && path == "/v1/models" {
                        let json_body = json!({
                            "data": [{ "id": "MiniCPM5-15B-A2.5B" }]
                        })
                        .to_string();
                        write_http_json(&mut socket, "200 OK", &json_body).await;
                        return;
                    }

                    if method == "GET" && path == "/props" {
                        let json_body = json!({
                            "default_generation_settings": { "n_ctx": 32768 },
                            "chat_template": "minicpm5"
                        })
                        .to_string();
                        write_http_json(&mut socket, "200 OK", &json_body).await;
                        return;
                    }

                    if method == "POST" && path == "/v1/chat/completions" {
                        if let Ok(parsed) = serde_json::from_str::<Value>(&body) {
                            req_store.lock().await.push(parsed);
                        }
                        let next = queue_store.lock().await.pop_front().unwrap_or_else(|| {
                            MockReply::Message {
                                reasoning: None,
                                content: "Fallback reply.".to_string(),
                            }
                        });
                        let sse = render_sse_reply(next);
                        write_http_sse(&mut socket, &sse).await;
                        return;
                    }

                    write_http_json(&mut socket, "404 Not Found", "{\"error\":\"not found\"}").await;
                });
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{}/v1", addr.port()),
            recorded_requests,
            queue,
            _task: task,
        }
    }

    pub async fn enqueue(&self, reply: MockReply) {
        self.queue.lock().await.push_back(reply);
    }
}

pub async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<(String, String, String)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }
    let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = header_str.lines();
    let req_line = lines.next()?.split_whitespace().collect::<Vec<_>>();
    if req_line.len() < 2 {
        return None;
    }
    let method = req_line[0].to_string();
    let path = req_line[1].to_string();

    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse().unwrap_or(0);
            }
        }
    }

    while buf.len() - header_end < content_len {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = String::from_utf8_lossy(&buf[header_end..header_end + content_len]).to_string();
    Some((method, path, body))
}

pub async fn write_http_json(socket: &mut tokio::net::TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
}

pub async fn write_http_sse(socket: &mut tokio::net::TcpStream, body: &str) {
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
}

pub fn render_sse_reply(reply: MockReply) -> String {
    let mut chunks = Vec::new();
    match reply {
        MockReply::Message { reasoning, content } => {
            if let Some(r) = reasoning {
                chunks.push(format!(
                    "data: {}\n\n",
                    json!({
                        "choices": [{ "index": 0, "delta": { "reasoning_content": r } }]
                    })
                ));
            }
            chunks.push(format!(
                "data: {}\n\n",
                json!({
                    "choices": [{ "index": 0, "delta": { "content": content } }]
                })
            ));
            chunks.push(format!(
                "data: {}\n\n",
                json!({
                    "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }]
                })
            ));
        }
        MockReply::ToolCalls { reasoning, calls } => {
            if let Some(r) = reasoning {
                chunks.push(format!(
                    "data: {}\n\n",
                    json!({
                        "choices": [{ "index": 0, "delta": { "reasoning_content": r } }]
                    })
                ));
            }
            let delta_calls: Vec<Value> = calls
                .into_iter()
                .enumerate()
                .map(|(i, (id, name, args))| {
                    json!({
                        "index": i,
                        "id": id,
                        "type": "function",
                        "function": {
                            "name": name,
                            "arguments": args.to_string(),
                        }
                    })
                })
                .collect();
            chunks.push(format!(
                "data: {}\n\n",
                json!({
                    "choices": [{ "index": 0, "delta": { "tool_calls": delta_calls } }]
                })
            ));
            chunks.push(format!(
                "data: {}\n\n",
                json!({
                    "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }]
                })
            ));
        }
    }
    chunks.push("data: [DONE]\n\n".to_string());
    chunks.join("")
}
