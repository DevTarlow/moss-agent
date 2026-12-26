//! The whole backend driven end to end: a throwaway install, a mock model server, and
//! the real turn engine, tools, gates and stores.
//!
//! The harness lives in `common` so a second file can drive the same one; every behaviour
//! these tests assert is the app's, not the model's.

mod common;

use std::collections::HashMap;
use std::sync::Arc;

use common::{Harness, MockReply, MockServer, TempDir};
use moss_agent_lib::engine::team::{BotNote, CreateRoomInput};
use moss_agent_lib::engine::turn::StartTurnInput;
use moss_agent_lib::model::setup::setup_report;
use moss_agent_lib::plugins::shell::{sanitize_shell_env, SHELL_PLUGIN_NAME};
use moss_agent_lib::protocol::{
    pending_gates_in, pending_questions_in, BotAccentColor, PermissionPreset, PluginPreference,
    SessionEvent, TurnMode,
};
use moss_agent_lib::store::bots::{CreateBotAvatar, CreateBotInput};
use moss_agent_lib::store::memory::capture_personal;
use moss_agent_lib::store::settings::{SettingsPatch, UpsertEndpointInput};
use moss_agent_lib::tools::contract::ToolContext;
use moss_agent_lib::tools::core_tools::all_core_tools;
use moss_agent_lib::tools::gate::describe_gate;
use serde_json::{json, Value};
use tokio::fs;
use tokio_util::sync::CancellationToken;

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

    // Ensure UI events were dispatched deterministically without sleeping.
    assert!(!h.events.lock().unwrap().is_empty());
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

    // --- Scenario B: edit_file declined -> preview populated & file untouched ---
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "call_edit".to_string(),
            "edit_file".to_string(),
            json!({ "path": "doc.txt", "find": "line2", "replace": "lineTWO" }),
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
    let edit_preview = paused_edit.pending_gates[0]
        .preview
        .as_ref()
        .expect("edit_file gate preview");
    assert_eq!(edit_preview.before.as_deref(), Some("line2"));
    assert_eq!(edit_preview.after.as_deref(), Some("lineTWO"));
    h.engine.approve(&sid, "call_edit", false).await.unwrap();
    assert_eq!(
        fs::read_to_string(space.path().join("doc.txt")).await.unwrap(),
        "v1\nline2"
    );

    // --- Scenario B2: edit_file approved -> file updated on disk ---
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "call_edit_ok".to_string(),
            "edit_file".to_string(),
            json!({ "path": "doc.txt", "find": "line2", "replace": "lineTWO" }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Edited doc.txt.".to_string(),
    })
    .await;

    h.engine
        .start(StartTurnInput {
            session_id: Some(sid.clone()),
            text: "Apply edit to doc.txt".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start turn B2");
    let paused_edit2 = h.engine.transcript(&sid).await.unwrap();
    assert_eq!(paused_edit2.pending_gates.len(), 1);
    h.engine.approve(&sid, "call_edit_ok", true).await.unwrap();
    assert_eq!(
        fs::read_to_string(space.path().join("doc.txt")).await.unwrap(),
        "v1\nlineTWO"
    );
    fs::write(space.path().join("doc.txt"), "v1\nline2")
        .await
        .unwrap();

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

#[tokio::test]
async fn p0_p1_regression_suite_covers_abort_empty_space_reasoning_loops_budgets_and_failures() {
    use moss_agent_lib::protocol::BudgetSettings;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    // 1. Abort and timeout immediately cancel a blocked HTTP stream (P0 #2).
    let slow_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let slow_addr = slow_listener.local_addr().unwrap();
    let slow_server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = slow_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let Some((method, path, _)) = common::read_http_request(&mut sock).await else {
                    return;
                };
                if method == "GET" && path == "/v1/models" {
                    common::write_http_json(
                        &mut sock,
                        "200 OK",
                        r#"{"data":[{"id":"MiniCPM5-15B-A2.5B"}]}"#,
                    )
                    .await;
                    return;
                }
                if method == "GET" && path == "/props" {
                    common::write_http_json(
                        &mut sock,
                        "200 OK",
                        r#"{"default_generation_settings":{"n_ctx":32768}}"#,
                    )
                    .await;
                    return;
                }
                if method == "POST" && path == "/v1/chat/completions" {
                    let hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.flush().await;
                    // Hold stream open for 30s unless client cancels.
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                }
            });
        }
    });

    let slow_data = TempDir::new("slow-data");
    let h_slow = Harness::new(slow_data.path(), false).await;
    h_slow
        .settings
        .upsert_endpoint(UpsertEndpointInput {
            id: Some("slow".to_string()),
            name: "Slow".to_string(),
            url: format!("http://127.0.0.1:{}/v1", slow_addr.port()),
            model: None,
            auth_ref: None,
            max_concurrent: None,
            sampling_mode: None,
        })
        .await
        .unwrap();
    h_slow.settings.set_default_endpoint("slow").await.unwrap();

    // 1a. Manual abort cancels blocked stream rapidly AND concurrent start is refused.
    let sid_abort = uuid::Uuid::new_v4().to_string();
    let engine_run = h_slow.engine.clone();
    let sid_clone = sid_abort.clone();
    let turn_task = tokio::spawn(async move {
        engine_run
            .start(StartTurnInput {
                session_id: Some(sid_clone),
                text: "Wait forever".to_string(),
                space_id: None,
                bot_id: Some("moss".to_string()),
                agent_name: Some("Moss".to_string()),
                session_meta: None,
                skip_user_message: false,
                mode: Some(TurnMode::Normal),
            })
            .await
    });
    // Wait until the turn leaves `starting` and is registered in `active` (slow CI runners
    // can spend >80ms on the initial probe + session creation before entering `active`).
    let ready_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !h_slow.engine.is_running(&sid_abort).await {
        assert!(
            std::time::Instant::now() < ready_deadline,
            "turn never entered active state"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let dup = h_slow
        .engine
        .start(StartTurnInput {
            session_id: Some(sid_abort.clone()),
            text: "Concurrent".to_string(),
            space_id: None,
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await;
    assert!(dup.is_err(), "concurrent start on same session must fail");
    let t_abort = std::time::Instant::now();
    assert!(h_slow.engine.abort(&sid_abort).await);
    turn_task.await.unwrap().unwrap();
    assert!(
        t_abort.elapsed() < std::time::Duration::from_secs(3),
        "abort took too long: {:?}",
        t_abort.elapsed()
    );
    let aborted = h_slow.engine.transcript(&sid_abort).await.unwrap();
    assert!(aborted
        .events
        .iter()
        .any(|e| matches!(e, SessionEvent::TurnAborted { .. })));

    // 1b. Timeout cancels blocked stream rapidly (timeout path verified directly in engine::turn unit tests
    // because SettingsStore enforces timeoutMs >= 30_000 per Invariant 25).
    slow_server.abort();

    // 2. Empty workspace_root refusal on resumed gate (P0 #3).
    let data = TempDir::new("reg-data");
    let space = TempDir::new("reg-space");
    let mock = MockServer::start().await;
    let h = Harness::new(data.path(), false).await;
    h.settings
        .upsert_endpoint(UpsertEndpointInput {
            id: Some("local".to_string()),
            name: "Mock".to_string(),
            url: mock.base_url.clone(),
            model: None,
            auth_ref: None,
            max_concurrent: None,
            sampling_mode: None,
        })
        .await
        .unwrap();
    h.settings.set_default_endpoint("local").await.unwrap();
    let s = h
        .settings
        .add_space(&space.path().to_string_lossy())
        .await
        .unwrap();
    let space_id = s.active_space_id.clone().unwrap();
    fs::write(space.path().join("target.txt"), "original")
        .await
        .unwrap();

    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("Thinking before editing target.".to_string()),
        calls: vec![(
            "gate_missing_space".to_string(),
            "write_file".to_string(),
            json!({ "path": "moss-should-not-write-here.txt", "content": "PWNED" }),
        )],
    })
    .await;
    // Wait: make target.txt overwrite so it pauses at a gate!
    let _ = mock.queue.lock().await.pop_front();
    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("Thinking before overwriting target.".to_string()),
        calls: vec![(
            "gate_missing_space".to_string(),
            "write_file".to_string(),
            json!({ "path": "target.txt", "content": "PWNED" }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Space is missing, could not write.".to_string(),
    })
    .await;

    let sid_space = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Overwrite target.txt".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .unwrap();
    let paused_sp = h.engine.transcript(&sid_space).await.unwrap();
    assert_eq!(paused_sp.pending_gates.len(), 1);
    // P1 #4 check: reasoning persisted on tool-calling turn even with empty visible text!
    assert!(paused_sp.events.iter().any(|e| matches!(
        e,
        SessionEvent::AssistantMessage { text, reasoning: Some(r), .. }
            if text.is_empty() && r.contains("Thinking before overwriting")
    )));
    // Delete the Space while gate is pending!
    h.settings.remove_space(&space_id).await.unwrap();
    h.engine
        .approve(&sid_space, "gate_missing_space", true)
        .await
        .unwrap();
    let after_sp = h.engine.transcript(&sid_space).await.unwrap();
    assert!(after_sp.events.iter().any(|e| matches!(
        e,
        SessionEvent::ToolResult { call_id, ok: false, result, .. }
            if call_id == "gate_missing_space"
                && result.as_str().unwrap_or("").contains("no longer available")
    )));
    assert_eq!(
        fs::read_to_string(space.path().join("target.txt")).await.unwrap(),
        "original"
    );
    assert!(!std::path::Path::new("target.txt").exists());

    // Re-add space for remaining tests.
    let s2 = h
        .settings
        .add_space(&space.path().to_string_lossy())
        .await
        .unwrap();
    let space_id = s2.active_space_id.unwrap();

    // 3. Parallel max_tool_calls enforced BEFORE executing extra calls (P1 #6).
    h.settings
        .save(SettingsPatch {
            budgets: Some(BudgetSettings {
                max_steps: Some(6),
                max_tool_calls: Some(2),
                timeout_ms: Some(30_000),
            }),
            ..Default::default()
        })
        .await
        .unwrap();
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![
            (
                "p1".to_string(),
                "write_file".to_string(),
                json!({ "path": "p1.txt", "content": "1" }),
            ),
            (
                "p2".to_string(),
                "write_file".to_string(),
                json!({ "path": "p2.txt", "content": "2" }),
            ),
            (
                "p3".to_string(),
                "write_file".to_string(),
                json!({ "path": "p3.txt", "content": "3" }),
            ),
        ],
    })
    .await;
    let sid_par = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Write three files in parallel".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .unwrap();
    assert!(space.path().join("p1.txt").exists());
    assert!(space.path().join("p2.txt").exists());
    assert!(!space.path().join("p3.txt").exists(), "third call must NOT execute past max_tool_calls=2");
    let par_tx = h.engine.transcript(&sid_par).await.unwrap();
    assert!(par_tx.events.iter().any(|e| matches!(
        e,
        SessionEvent::TurnFailed { code: Some(c), .. } if c == "tools"
    )));

    // 4. Second-promise fails with code="promise".
    h.settings
        .save(SettingsPatch {
            budgets: Some(BudgetSettings {
                max_steps: Some(6),
                max_tool_calls: Some(6),
                timeout_ms: Some(30_000),
            }),
            ..Default::default()
        })
        .await
        .unwrap();
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Let me check that file.".to_string(),
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Let me inspect that right now.".to_string(),
    })
    .await;
    let sid_prom = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Promise twice".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .unwrap();
    let prom_tx = h.engine.transcript(&sid_prom).await.unwrap();
    assert!(prom_tx.events.iter().any(|e| matches!(
        e,
        SessionEvent::TurnFailed { code: Some(c), .. } if c == "promise"
    )));

    // 5. Second-silence fails with code="silent".
    mock.enqueue(MockReply::Message {
        reasoning: Some("thought only".to_string()),
        content: String::new(),
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: String::new(),
    })
    .await;
    let sid_sil = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Stay silent twice".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .unwrap();
    let sil_tx = h.engine.transcript(&sid_sil).await.unwrap();
    assert!(sil_tx.events.iter().any(|e| matches!(
        e,
        SessionEvent::TurnFailed { code: Some(c), .. } if c == "silent"
    )));

    // 6. Reordered JSON keys still trip the 3x loop breaker in a live turn (P1 #5).
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "k1".to_string(),
            "list_dir".to_string(),
            json!({ "path": ".", "depth": 1 }),
        )],
    })
    .await;
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "k2".to_string(),
            "list_dir".to_string(),
            json!({ "depth": 1, "path": "." }),
        )],
    })
    .await;
    mock.enqueue(MockReply::ToolCalls {
        reasoning: None,
        calls: vec![(
            "k3".to_string(),
            "list_dir".to_string(),
            json!({ "path": ".", "depth": 1 }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Stopped after loop breaker.".to_string(),
    })
    .await;
    let sid_keys = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "List with reordered keys".to_string(),
            space_id: Some(space_id),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .unwrap();
    let keys_tx = h.engine.transcript(&sid_keys).await.unwrap();
    assert!(keys_tx.events.iter().any(|e| matches!(
        e,
        SessionEvent::ToolResult { call_id, ok: false, result, .. }
            if call_id == "k3" && result.as_str().unwrap_or("").contains("already made this exact call twice")
    )));
}
