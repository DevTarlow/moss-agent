use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use moss_agent_lib::engine::team::{BotNote, CreateRoomInput, TeamOrchestrator};
use moss_agent_lib::engine::turn::{StartTurnInput, TurnEngine};
use moss_agent_lib::model::probe::ProbeCache;
use moss_agent_lib::model::scheduler::EndpointScheduler;
use moss_agent_lib::model::setup::setup_report;
use moss_agent_lib::plugins::shell::{sanitize_shell_env, SHELL_PLUGIN_NAME};
use moss_agent_lib::plugins::PluginHost;
use moss_agent_lib::protocol::{
    pending_gates_in, pending_questions_in, AgentUiEvent, BotAccentColor, PermissionPreset,
    PluginPreference, SessionEvent, TurnMode,
};
use moss_agent_lib::store::bots::{BotStore, CreateBotAvatar, CreateBotInput};
use moss_agent_lib::store::checkpoints::CheckpointStore;
use moss_agent_lib::store::memory::{capture_personal, MemoryStore};
use moss_agent_lib::store::secrets::SecretVault;
use moss_agent_lib::store::sessions::FileSessionStore;
use moss_agent_lib::store::settings::{SettingsPatch, SettingsStore, UpsertEndpointInput};
use moss_agent_lib::tools::contract::ToolContext;
use moss_agent_lib::tools::core_tools::all_core_tools;
use moss_agent_lib::tools::gate::describe_gate;
use serde_json::{json, Value};
use tokio::fs;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("moss-e2e-{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Harness {
    settings: Arc<SettingsStore>,
    sessions: Arc<FileSessionStore>,
    memory: Arc<MemoryStore>,
    bots: Arc<BotStore>,
    checkpoints: Arc<CheckpointStore>,
    team: Arc<TeamOrchestrator>,
    plugins: Arc<PluginHost>,
    engine: Arc<TurnEngine>,
    events: Arc<Mutex<Vec<AgentUiEvent>>>,
}

impl Harness {
    async fn new(data_dir: &Path, scripted: bool) -> Self {
        let events = Arc::new(Mutex::new(Vec::new()));
        let events_sink = events.clone();
        let emit: Arc<dyn Fn(AgentUiEvent) + Send + Sync> = Arc::new(move |ev| {
            let sink = events_sink.clone();
            tokio::spawn(async move {
                sink.lock().await.push(ev);
            });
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
enum MockReply {
    Message {
        reasoning: Option<String>,
        content: String,
    },
    ToolCalls {
        reasoning: Option<String>,
        calls: Vec<(String, String, Value)>,
    },
}

struct MockServer {
    base_url: String,
    recorded_requests: Arc<Mutex<Vec<Value>>>,
    queue: Arc<Mutex<VecDeque<MockReply>>>,
    _task: tokio::task::JoinHandle<()>,
}

impl MockServer {
    async fn start() -> Self {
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

    async fn enqueue(&self, reply: MockReply) {
        self.queue.lock().await.push_back(reply);
    }
}

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<(String, String, String)> {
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

async fn write_http_json(socket: &mut tokio::net::TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
}

async fn write_http_sse(socket: &mut tokio::net::TcpStream, body: &str) {
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
}

fn render_sse_reply(reply: MockReply) -> String {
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

#[tokio::test]
async fn scripted_turn_handles_normal_gates_and_failures() {
    let data = TempDir::new("scripted-data");
    let space = TempDir::new("scripted-space");
    let h = Harness::new(data.path(), true).await;

    let added = h
        .settings
        .add_space(&space.path().to_string_lossy())
        .await
        .expect("add space");
    let space_id = added.active_space_id.clone().expect("active space id");

    // 1. Normal scripted turn with tool call, reasoning, and completion.
    let sid = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Read notes.txt".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start scripted turn");

    let t = h.engine.transcript(&sid).await.expect("transcript");
    assert!(t.pending_gates.is_empty());
    assert!(t.events.iter().any(|e| matches!(e, SessionEvent::TurnCompleted { .. })));
    assert!(t.events.iter().any(|e| matches!(
        e,
        SessionEvent::AssistantMessage { text, reasoning: Some(_), .. }
            if text.contains("line two")
    )));

    // 2. Scripted delete -> pause at gate -> decline.
    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Please delete notes.txt".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start delete turn");

    let paused = h.engine.transcript(&sid).await.expect("paused transcript");
    assert_eq!(paused.pending_gates.len(), 1);
    let call_id = paused.pending_gates[0].call_id.clone();

    h.engine
        .approve(&sid, &call_id, false)
        .await
        .expect("decline gate");
    let after_decline = h.engine.transcript(&sid).await.expect("after decline");
    assert!(after_decline.pending_gates.is_empty());
    assert!(after_decline.events.iter().any(|e| matches!(
        e,
        SessionEvent::AssistantMessage { text, .. } if text.contains("left the file alone")
    )));

    // 3. Scripted delete -> approve.
    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Please delete notes.txt now".to_string(),
            space_id: Some(space_id),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start second delete turn");
    let paused2 = h.engine.transcript(&sid).await.expect("paused2");
    assert_eq!(paused2.pending_gates.len(), 1);
    h.engine
        .approve(&sid, &paused2.pending_gates[0].call_id, true)
        .await
        .expect("approve gate");
    let after_approve = h.engine.transcript(&sid).await.expect("after approve");
    assert!(after_approve.pending_gates.is_empty());
    assert!(after_approve.events.iter().any(|e| matches!(
        e,
        SessionEvent::AssistantMessage { text, .. } if text.contains("Done: it is gone.")
    )));

    // 4. Scripted failure turn.
    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Please fail".to_string(),
            space_id: None,
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start fail turn");
    let after_fail = h.engine.transcript(&sid).await.expect("after fail");
    assert!(after_fail.events.iter().any(|e| matches!(e, SessionEvent::TurnFailed { .. })));

    // Ensure UI events were dispatched.
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    assert!(!h.events.lock().await.is_empty());
}

#[tokio::test]
async fn live_http_engine_runs_tools_gates_checkpoints_questions_plan_loops_and_promises() {
    let data = TempDir::new("http-data");
    let space = TempDir::new("http-space");
    let mock = MockServer::start().await;
    let h = Harness::new(data.path(), false).await;

    h.settings
        .upsert_endpoint(UpsertEndpointInput {
            id: Some("local".to_string()),
            name: "Mock Llama".to_string(),
            url: mock.base_url.clone(),
            model: None,
            auth_ref: None,
            max_concurrent: None,
            sampling_mode: None,
        })
        .await
        .expect("upsert endpoint");
    h.settings
        .set_default_endpoint("local")
        .await
        .expect("set default endpoint");
    let settings = h
        .settings
        .add_space(&space.path().to_string_lossy())
        .await
        .expect("add space");
    let space_id = settings.active_space_id.clone().expect("space id");
    let space_str = space.path().to_string_lossy().to_string();

    // Probe model & verify setup diagnostics against mock server.
    let status = moss_agent_lib::model::probe::probe_model(&mock.base_url, 32768, None).await;
    assert!(status.ok);
    assert_eq!(status.model.as_deref(), Some("MiniCPM5-15B-A2.5B"));
    assert_eq!(status.context_tokens, Some(32768));
    let report = setup_report(&status, None);
    assert!(report.checks.iter().any(|c| c.id == "model" && c.state == "ok"));

    // --- Scenario A: write_file create (auto) -> write_file overwrite (gated) -> approve -> undo ---
    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("Create the file first.".to_string()),
        calls: vec![(
            "call_create".to_string(),
            "write_file".to_string(),
            json!({ "path": "doc.txt", "content": "v1\nline2" }),
        )],
    })
    .await;
    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("Now overwrite it.".to_string()),
        calls: vec![(
            "call_overwrite".to_string(),
            "write_file".to_string(),
            json!({ "path": "doc.txt", "content": "v2\nchanged" }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: Some("Overwrite succeeded.".to_string()),
        content: "Updated doc.txt to v2.".to_string(),
    })
    .await;

    let sid = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Create then update doc.txt".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start turn A");

    // New file was created immediately before pausing at the overwrite gate.
    assert_eq!(
        fs::read_to_string(space.path().join("doc.txt")).await.unwrap(),
        "v1\nline2"
    );
    let paused = h.engine.transcript(&sid).await.expect("paused transcript");
    let gates = pending_gates_in(&paused.events);
    assert_eq!(gates.len(), 1);
    assert_eq!(gates[0].call_id, "call_overwrite");
    let preview = gates[0].preview.as_ref().expect("gate preview");
    assert_eq!(preview.before.as_deref(), Some("v1\nline2"));
    assert_eq!(preview.after.as_deref(), Some("v2\nchanged"));

    h.engine
        .approve(&sid, "call_overwrite", true)
        .await
        .expect("approve overwrite");

    assert_eq!(
        fs::read_to_string(space.path().join("doc.txt")).await.unwrap(),
        "v2\nchanged"
    );
    let done_a = h.engine.transcript(&sid).await.expect("done A");
    assert!(done_a.events.iter().any(|e| matches!(
        e,
        SessionEvent::AssistantMessage { text, .. } if text == "Updated doc.txt to v2."
    )));

    // Undo the overwrite checkpoint back to v1\nline2.
    let overwrite_cp_id = done_a
        .events
        .iter()
        .find_map(|e| match e {
            SessionEvent::CheckpointCreated {
                checkpoint_id,
                call_id,
                ..
            } if call_id == "call_overwrite" => Some(checkpoint_id.clone()),
            _ => None,
        })
        .expect("overwrite checkpoint recorded");

    let undo_res = h
        .checkpoints
        .restore(&sid, &overwrite_cp_id, &space_str, false)
        .await;
    assert!(undo_res.ok, "undo failed: {:?}", undo_res.message);
    assert_eq!(
        fs::read_to_string(space.path().join("doc.txt")).await.unwrap(),
        "v1\nline2"
    );

    // Drift detection when file is modified externally before undo.
    fs::write(space.path().join("doc.txt"), "external-edit")
        .await
        .unwrap();
    let drift_res = h
        .checkpoints
        .restore(&sid, &overwrite_cp_id, &space_str, false)
        .await;
    assert!(!drift_res.ok);
    assert_eq!(drift_res.drifted, Some(true));
    let forced_res = h
        .checkpoints
        .restore(&sid, &overwrite_cp_id, &space_str, true)
        .await;
    assert!(forced_res.ok);

    // --- Scenario B: edit_file declined -> file untouched ---
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "call_edit".to_string(),
            "edit_file".to_string(),
            json!({ "path": "doc.txt", "old_text": "line2", "new_text": "lineTWO" }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Okay, kept line2.".to_string(),
    })
    .await;

    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Edit doc.txt".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start turn B");
    let paused_edit = h.engine.transcript(&sid).await.unwrap();
    assert_eq!(paused_edit.pending_gates.len(), 1);
    assert_eq!(paused_edit.pending_gates[0].tool, "edit_file");
    h.engine.approve(&sid, "call_edit", false).await.unwrap();
    assert_eq!(
        fs::read_to_string(space.path().join("doc.txt")).await.unwrap(),
        "v1\nline2"
    );

    // --- Scenario C: ask_user question pause and answer resumption ---
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "call_q".to_string(),
            "ask_user".to_string(),
            json!({
                "question": "Which format?",
                "options": ["JSON", "YAML"]
            }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Using JSON.".to_string(),
    })
    .await;

    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Ask me".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start turn C");
    let paused_q = h.engine.transcript(&sid).await.unwrap();
    let qs = pending_questions_in(&paused_q.events);
    assert_eq!(qs.len(), 1);
    assert_eq!(qs[0].question, "Which format?");
    h.engine.answer_question(&sid, "call_q", "JSON").await.unwrap();
    let after_q = h.engine.transcript(&sid).await.unwrap();
    assert!(pending_questions_in(&after_q.events).is_empty());
    assert!(after_q.events.iter().any(|e| matches!(
        e,
        SessionEvent::AssistantMessage { text, .. } if text == "Using JSON."
    )));

    // --- Scenario D: Plan mode removes mutating tools from wire request ---
    let req_count_before = mock.recorded_requests.lock().await.len();
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Plan ready.".to_string(),
    })
    .await;
    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Make a plan".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Plan),
        })
        .await
        .expect("start plan turn");
    let reqs = mock.recorded_requests.lock().await;
    let plan_req = &reqs[req_count_before];
    let tool_names: Vec<&str> = plan_req["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"read_file"));
    assert!(!tool_names.contains(&"write_file"));
    assert!(!tool_names.contains(&"edit_file"));
    assert!(!tool_names.contains(&"delete_file"));
    drop(reqs);

    // --- Scenario E: Promise continuation nudges model to actually invoke tool ---
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Let me check doc.txt.".to_string(),
    })
    .await;
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "call_read_after_promise".to_string(),
            "read_file".to_string(),
            json!({ "path": "doc.txt" }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "doc.txt starts with v1.".to_string(),
    })
    .await;

    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Check doc.txt".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start promise turn");
    let after_promise = h.engine.transcript(&sid).await.unwrap();
    assert!(after_promise.events.iter().any(|e| matches!(
        e,
        SessionEvent::ToolResult { call_id, ok: true, .. } if call_id == "call_read_after_promise"
    )));
    assert!(after_promise.events.iter().any(|e| matches!(
        e,
        SessionEvent::AssistantMessage { text, .. } if text == "doc.txt starts with v1."
    )));

    // --- Scenario F: 3x identical tool loop breaker ---
    for i in 1..=3 {
        mock.enqueue(MockReply::ToolCalls {
            reasoning: None,
            calls: vec![(
                format!("loop_{i}"),
                "list_dir".to_string(),
                json!({ "path": "." }),
            )],
        })
        .await;
    }
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Stopped looping.".to_string(),
    })
    .await;

    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "List repeatedly".to_string(),
            space_id: Some(space_id),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start loop turn");
    let after_loop = h.engine.transcript(&sid).await.unwrap();
    assert!(after_loop.events.iter().any(|e| matches!(
        e,
        SessionEvent::ToolResult { call_id, ok: false, result, .. }
            if call_id == "loop_3" && result.as_str().unwrap_or("").contains("already made this exact call twice")
    )));
}

#[tokio::test]
async fn stores_tools_plugins_team_and_memory_invariants() {
    let data = TempDir::new("misc-data");
    let space = TempDir::new("misc-space");
    let h = Harness::new(data.path(), true).await;

    // 1. Memory personal capture + Settings budget bounds.
    capture_personal(&h.memory, "My name is Tarlow and I live in Seattle.").await;
    let mem = h.memory.read().await;
    assert!(mem.contains("Tarlow"));
    assert!(mem.contains("Seattle"));

    let bad_patch = SettingsPatch {
        budgets: Some(moss_agent_lib::protocol::BudgetSettings {
            max_steps: Some(999),
            max_tool_calls: None,
            timeout_ms: None,
        }),
        ..Default::default()
    };
    assert!(h.settings.save(bad_patch).await.is_err());

    // 2. SessionStore UUID validation & damaged line reporting (still listed!).
    assert!(h.sessions.read("../escape").await.is_err());
    let valid_id = uuid::Uuid::new_v4().to_string();
    h.sessions
        .append(
            &valid_id,
            &[SessionEvent::SessionCreated {
                id: uuid::Uuid::new_v4().to_string(),
                session_id: valid_id.clone(),
                at: "2026-01-01T00:00:00.000Z".to_string(),
                title: "Healthy Thread".to_string(),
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
    h.sessions.rename(&valid_id, "Renamed Thread").await.unwrap();
    assert_eq!(h.sessions.search("Renamed", 10).await.len(), 1);

    let broken_id = uuid::Uuid::new_v4().to_string();
    fs::write(h.sessions.file_path(&broken_id).unwrap(), "{not json\n")
        .await
        .unwrap();
    assert!(h.sessions.read(&broken_id).await.is_err());
    let listed = h.sessions.list().await;
    let broken_row = listed.iter().find(|s| s.id == broken_id).expect("broken session listed");
    assert!(broken_row.problem.is_some());

    // 3. CoreTools: search_files on a single file path, read_file offset, large-file write refusal.
    let space_str = space.path().to_string_lossy().to_string();
    fs::write(space.path().join("single.txt"), "alpha\nbeta\ngamma\ndelta\n")
        .await
        .unwrap();
    let big_content = "x\n".repeat(40_000);
    fs::write(space.path().join("huge.txt"), &big_content).await.unwrap();

    let ctx = Arc::new(ToolContext {
        workspace_root: space_str.clone(),
        cancel: CancellationToken::new(),
        session_id: valid_id.clone(),
        space_id: None,
        bot_id: None,
        memory: Some(h.memory.clone()),
        bot_memory: None,
        context_tokens: Some(32_768),
    });

    let tools = all_core_tools();
    let search_tool = tools.iter().find(|t| t.name == "search_files").unwrap();
    let mut sargs = HashMap::new();
    sargs.insert("query".to_string(), Value::String("gamma".to_string()));
    sargs.insert("path".to_string(), Value::String("single.txt".to_string()));
    let sres = (search_tool.execute)(sargs, ctx.clone()).await;
    assert!(sres.ok);
    assert!(sres.result.as_str().unwrap().contains("single.txt:3: gamma"));

    let read_tool = tools.iter().find(|t| t.name == "read_file").unwrap();
    let mut rargs = HashMap::new();
    rargs.insert("path".to_string(), Value::String("single.txt".to_string()));
    rargs.insert("from".to_string(), json!(2));
    rargs.insert("lines".to_string(), json!(2));
    let rres = (read_tool.execute)(rargs, ctx.clone()).await;
    assert!(rres.ok);
    let rtext = rres.result.as_str().unwrap();
    assert!(rtext.starts_with("beta\ngamma\n"), "unexpected read: {rtext}");
    assert!(rtext.contains("from=4"), "missing continuation hint: {rtext}");

    let write_tool = tools.iter().find(|t| t.name == "write_file").unwrap();
    let mut wargs = HashMap::new();
    wargs.insert("path".to_string(), Value::String("huge.txt".to_string()));
    wargs.insert("content".to_string(), Value::String("truncated".to_string()));
    let wres = (write_tool.execute)(wargs, ctx.clone()).await;
    assert!(!wres.ok);
    assert!(wres.result.as_str().unwrap().contains("whole file was never sent"));

    let mut preview_args = HashMap::new();
    preview_args.insert("path".to_string(), Value::String("single.txt".to_string()));
    preview_args.insert("content".to_string(), Value::String("new content".to_string()));
    let gate_desc = describe_gate("write_file", &preview_args, Some(&space_str)).await;
    assert!(gate_desc.preview.is_some());

    // 4. Built-in plugin-shell + Space-local ESM plugin quarantine & unsupported notice.
    let space_plugin_dir = space.path().join(".agents").join("plugins").join("custom-esm");
    fs::create_dir_all(&space_plugin_dir).await.unwrap();
    fs::write(
        space_plugin_dir.join("moss-plugin.json"),
        json!({
            "name": "custom-esm",
            "version": "1.0.0",
            "description": "Legacy ESM plugin",
            "main": "index.mjs"
        })
        .to_string(),
    )
    .await
    .unwrap();
    fs::write(space_plugin_dir.join("index.mjs"), "export function apply() {}\n")
        .await
        .unwrap();

    h.settings
        .add_space(&space_str)
        .await
        .expect("register space for plugin scan");

    let mut plugin_prefs = HashMap::new();
    plugin_prefs.insert(
        SHELL_PLUGIN_NAME.to_string(),
        PluginPreference {
            enabled: true,
            approved: None,
            fingerprint: None,
            config: None,
        },
    );
    h.settings
        .save(SettingsPatch {
            plugins: Some(plugin_prefs),
            ..Default::default()
        })
        .await
        .unwrap();
    let (summaries, _) = h.plugins.reconcile(true).await;

    let esm = summaries
        .iter()
        .find(|p| p.name == "custom-esm")
        .expect("discovered space plugin");
    assert!(esm.requires_approval);
    assert!(!esm.approved);
    assert!(esm.error.is_none());

    // Approve & enable with matching entry SHA-256 -> reports unsupported ESM guidance cleanly.
    let discovered = h
        .plugins
        .discover_all()
        .await
        .into_iter()
        .find(|d| d.name == "custom-esm")
        .expect("discover custom-esm");
    let mut approved_map = h.settings.load().await.plugins.unwrap_or_default();
    approved_map.insert(
        esm.key.clone(),
        PluginPreference {
            enabled: true,
            approved: Some(true),
            fingerprint: discovered.entry_hash.clone(),
            config: None,
        },
    );
    h.settings
        .save(SettingsPatch {
            plugins: Some(approved_map),
            ..Default::default()
        })
        .await
        .unwrap();
    let (summaries2, _) = h.plugins.reconcile(true).await;
    let esm2 = summaries2.iter().find(|p| p.name == "custom-esm").unwrap();
    assert!(esm2.approved);
    assert_eq!(esm2.state, "error");
    assert!(esm2.error.as_deref().unwrap_or("").contains("plugin-mcp"));

    // Modify index.mjs -> SHA-256 mismatch flags modified and drops approval.
    fs::write(space_plugin_dir.join("index.mjs"), "export function apply() { return 1; }\n")
        .await
        .unwrap();
    let (summaries3, _) = h.plugins.reconcile(true).await;
    let esm3 = summaries3.iter().find(|p| p.name == "custom-esm").unwrap();
    assert!(esm3.modified);
    assert!(!esm3.approved);

    let shell = h
        .plugins
        .registered_tools(Some(&[SHELL_PLUGIN_NAME.to_string()]))
        .await;
    let run_cmd = shell.iter().find(|t| t.name == "run_command").expect("run_command");
    assert!((run_cmd.needs_approval.as_ref().unwrap())(&HashMap::new(), &ctx).await);

    let mut cmd_args = HashMap::new();
    cmd_args.insert("command".to_string(), Value::String("echo hello-moss".to_string()));
    let cmd_res = (run_cmd.execute)(cmd_args, ctx).await;
    assert!(cmd_res.ok);
    assert!(cmd_res.result.as_str().unwrap().contains("hello-moss"));

    // Secret env vars stripped from shell env.
    std::env::set_var("MOSS_TEST_API_KEY", "secret-123");
    let safe_env = sanitize_shell_env();
    assert!(!safe_env.contains_key("MOSS_TEST_API_KEY"));
    std::env::remove_var("MOSS_TEST_API_KEY");

    // 5. BotStore, Team Room creation, and BotInboxStore notes.
    let reviewer = h
        .bots
        .create(CreateBotInput {
            id: None,
            name: "Reviewer".to_string(),
            role: Some("Code Review".to_string()),
            avatar: Some(CreateBotAvatar {
                glyph: None,
                color: Some(BotAccentColor::Sky),
            }),
            instructions: Some("Inspect changes carefully.".to_string()),
            is_main: None,
            default_space_id: None,
            endpoint_id: None,
            sampling_mode: None,
            permission_preset: Some(PermissionPreset::ReadOnly),
            enabled_plugins: Some(vec!["plugin-team".to_string()]),
            budgets: None,
        })
        .await
        .expect("create bot");

    h.team
        .inbox
        .leave_note(
            &reviewer.id,
            BotNote {
                from_bot_id: "moss".to_string(),
                from_name: "Moss".to_string(),
                note: "Check edge cases.".to_string(),
                at: "2026-01-01T00:00:00.000Z".to_string(),
            },
        )
        .await
        .unwrap();
    let drained = h.team.inbox.drain(&reviewer.id).await;
    assert_eq!(drained.len(), 1);
    assert!(h.team.inbox.drain(&reviewer.id).await.is_empty());

    let room = h
        .team
        .create_room(CreateRoomInput {
            name: "Design Review".to_string(),
            space_id: None,
            member_bot_ids: vec!["moss".to_string(), reviewer.id.clone()],
            lead_bot_id: Some("moss".to_string()),
        })
        .await
        .expect("create room");
    assert_eq!(room.member_bot_ids.len(), 2);
}
