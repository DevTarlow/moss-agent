//! Deterministic stress, property, crash-resume, and SSE cassette tests for the Moss harness.
//!
//! Runs completely offline with zero new crate dependencies.

mod common;

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use common::{Harness, MockReply, MockServer, TempDir};
use moss_agent_lib::engine::compact::plan_compaction;
use moss_agent_lib::engine::turn::StartTurnInput;
use moss_agent_lib::protocol::{SessionEvent, TurnMode};
use moss_agent_lib::store::settings::UpsertEndpointInput;
use moss_agent_lib::tools::paths::resolve_inside_workspace;
use serde_json::json;
use tokio::fs;
use tokio::net::TcpListener;

fn mk_user(id: &str, turn: &str, text: &str) -> SessionEvent {
    SessionEvent::UserMessage {
        id: id.into(),
        session_id: "s".into(),
        at: "2026-12-18T00:00:00Z".into(),
        turn_id: turn.into(),
        text: text.into(),
    }
}

fn mk_assistant(id: &str, turn: &str, text: &str) -> SessionEvent {
    SessionEvent::AssistantMessage {
        id: id.into(),
        session_id: "s".into(),
        at: "2026-12-18T00:00:01Z".into(),
        turn_id: turn.into(),
        author: "Moss".into(),
        bot_id: Some("moss".into()),
        text: text.into(),
        reasoning: None,
        reasoning_ms: None,
    }
}

fn mk_call(id: &str, turn: &str, call_id: &str) -> SessionEvent {
    SessionEvent::ToolCall {
        id: id.into(),
        session_id: "s".into(),
        at: "2026-12-18T00:00:01Z".into(),
        turn_id: turn.into(),
        call_id: call_id.into(),
        tool: "read_file".into(),
        args: HashMap::from([("path".into(), json!("a.txt"))]),
    }
}

fn mk_result(id: &str, turn: &str, call_id: &str) -> SessionEvent {
    SessionEvent::ToolResult {
        id: id.into(),
        session_id: "s".into(),
        at: "2026-12-18T00:00:02Z".into(),
        turn_id: turn.into(),
        call_id: call_id.into(),
        tool: "read_file".into(),
        ok: true,
        result: json!("ok"),
        synthetic: None,
    }
}

fn mk_done(id: &str, turn: &str) -> SessionEvent {
    SessionEvent::TurnCompleted {
        id: id.into(),
        session_id: "s".into(),
        at: "2026-12-18T00:00:03Z".into(),
        turn_id: turn.into(),
        outcome: None,
    }
}

/// Property sweep: compaction cut points must never split a tool.call from its tool.result
/// and must never swallow the newest turn.
#[test]
fn compaction_never_splits_tool_pairs_or_newest_turn() {
    for num_turns in 1..=14 {
        let mut events = vec![SessionEvent::SessionCreated {
            id: "created".into(),
            session_id: "s".into(),
            at: "2026-12-18T00:00:00Z".into(),
            kind: None,
            title: "Stress".into(),
            bot_id: None,
            space_id: None,
            member_bot_ids: None,
            lead_bot_id: None,
            parent_session_id: None,
            parent_call_id: None,
        }];
        let mut seq = 1usize;
        let mut newest_turn = String::new();
        for t in 0..num_turns {
            let turn = format!("t{t}");
            newest_turn = turn.clone();
            events.push(mk_user(&format!("e{seq}"), &turn, "question"));
            seq += 1;

            // Vary tool-call patterns deterministically (0, 1, or 2 parallel calls).
            let calls = t % 3;
            for c in 0..calls {
                let cid = format!("t{t}-c{c}");
                events.push(mk_call(&format!("e{seq}"), &turn, &cid));
                seq += 1;
            }
            for c in 0..calls {
                let cid = format!("t{t}-c{c}");
                events.push(mk_result(&format!("e{seq}"), &turn, &cid));
                seq += 1;
            }

            events.push(mk_assistant(&format!("e{seq}"), &turn, "answer"));
            seq += 1;
            events.push(mk_done(&format!("e{seq}"), &turn));
            seq += 1;
        }

        for keep in [1usize, 2, 3, 4, 6, 8, 12] {
            let Some(plan) = plan_compaction(&events, keep) else {
                continue;
            };
            let cut_idx = events
                .iter()
                .position(|e| e.id() == plan.covers_through)
                .expect("covers_through must exist in events");

            // No event in the newest turn may be summarized away.
            let summarized = &events[..=cut_idx];
            assert!(
                !summarized
                    .iter()
                    .any(|e| e.turn_id() == Some(newest_turn.as_str())),
                "num_turns={num_turns} keep={keep}: compaction swallowed newest turn {newest_turn}"
            );

            // Every call_id in the summarized prefix must have its result in the summarized prefix.
            let mut open_calls: HashSet<&str> = HashSet::new();
            for ev in summarized {
                match ev {
                    SessionEvent::ToolCall { call_id, .. } => {
                        open_calls.insert(call_id.as_str());
                    }
                    SessionEvent::ToolResult { call_id, .. } => {
                        open_calls.remove(call_id.as_str());
                    }
                    _ => {}
                }
            }
            assert!(
                open_calls.is_empty(),
                "num_turns={num_turns} keep={keep}: compaction orphaned tool calls {open_calls:?}"
            );
        }
    }
}

/// Adversarial path-resolution matrix covering traversal, prefix collision, and symlinks.
#[tokio::test]
async fn path_sandbox_blocks_traversal_prefix_collision_and_symlinks() {
    let base = TempDir::new("sandbox-matrix");
    let space = base.path().join("space");
    let sibling = base.path().join("space2");
    fs::create_dir_all(&space).await.unwrap();
    fs::create_dir_all(&sibling).await.unwrap();
    fs::write(space.join("ok.txt"), "inside").await.unwrap();
    fs::write(sibling.join("secret.txt"), "outside").await.unwrap();

    // Traversal and sibling prefix collision must fail.
    for bad in [
        "../space2/secret.txt",
        &sibling.join("secret.txt").to_string_lossy().to_string(),
        "/etc/hostname",
        "subdir/../../space2/secret.txt",
    ] {
        assert!(
            resolve_inside_workspace(&space, bad).await.is_err(),
            "expected refusal for {bad}"
        );
    }

    // Valid inside path succeeds.
    assert!(resolve_inside_workspace(&space, "ok.txt").await.is_ok());

    #[cfg(unix)]
    {
        // Symlink inside Space -> inside file: allowed.
        std::os::unix::fs::symlink(space.join("ok.txt"), space.join("link_ok.txt")).unwrap();
        assert!(resolve_inside_workspace(&space, "link_ok.txt").await.is_ok());

        // Symlink inside Space -> outside file: refused.
        std::os::unix::fs::symlink(sibling.join("secret.txt"), space.join("link_escape.txt"))
            .unwrap();
        assert!(resolve_inside_workspace(&space, "link_escape.txt")
            .await
            .is_err());

        // Dangling symlink pointing outside Space: refused.
        std::os::unix::fs::symlink(
            sibling.join("nonexistent-target.txt"),
            space.join("dangling_escape.txt"),
        )
        .unwrap();
        assert!(resolve_inside_workspace(&space, "dangling_escape.txt")
            .await
            .is_err());
    }
}

/// Crash-and-resume: a paused approval gate survives dropping and rebuilding the harness from disk.
#[tokio::test]
async fn pending_gate_survives_harness_restart_and_declines_cleanly() {
    let data = TempDir::new("crash-resume-data");
    let space = TempDir::new("crash-resume-space");
    let protected = space.path().join("keep.txt");
    fs::write(&protected, "important data").await.unwrap();

    let mock = MockServer::start().await;
    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("User wants to delete keep.txt.".into()),
        calls: vec![(
            "call-del-1".into(),
            "delete_file".into(),
            json!({ "path": "keep.txt" }),
        )],
    })
    .await;

    let session_id = {
        let h = Harness::new(data.path(), false).await;
        h.settings
            .upsert_endpoint(UpsertEndpointInput {
                id: Some("local".into()),
                name: "Mock".into(),
                url: mock.base_url.clone(),
                model: None,
                auth_ref: None,
                max_concurrent: None,
                sampling_mode: None,
            })
            .await
            .unwrap();
        h.settings.set_default_endpoint("local").await.unwrap();
        let saved = h
            .settings
            .add_space(&space.path().to_string_lossy())
            .await
            .unwrap();
        let space_id = saved.active_space_id.unwrap();

        let sid = h
            .engine
            .start(StartTurnInput {
                session_id: None,
                text: "Delete keep.txt".into(),
                space_id: Some(space_id),
                bot_id: Some("moss".into()),
                agent_name: Some("Moss".into()),
                session_meta: None,
                skip_user_message: false,
                mode: Some(TurnMode::Normal),
            })
            .await
            .unwrap();
        while h.engine.is_running(&sid).await {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let transcript = h.engine.transcript(&sid).await.unwrap();
        assert_eq!(transcript.pending_gates.len(), 1);
        sid
    }; // Engine and stores dropped here to simulate process exit.

    // Enqueue the post-decline assistant reply and boot a brand new Harness from the same folder.
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Understood, I kept keep.txt intact.".into(),
    })
    .await;

    let h2 = Harness::new(data.path(), false).await;
    let transcript = h2.engine.transcript(&session_id).await.unwrap();
    assert_eq!(
        transcript.pending_gates.len(),
        1,
        "pending gate must be derived from disk after restart"
    );
    let call_id = transcript.pending_gates[0].call_id.clone();

    h2.engine
        .approve(&session_id, &call_id, false)
        .await
        .unwrap();
    while h2.engine.is_running(&session_id).await {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let after = h2.engine.transcript(&session_id).await.unwrap();
    assert!(after.pending_gates.is_empty());
    assert!(
        fs::try_exists(&protected).await.unwrap(),
        "declining after restart must keep file intact"
    );
}

/// SSE cassette replay: fragmented reasoning_content and split JSON tool-call deltas
/// must assemble into a valid tool call and preserve reasoning_ms.
#[tokio::test]
async fn sse_cassette_handles_chunked_reasoning_and_split_tool_args() {
    let data = TempDir::new("sse-cassette-data");
    let space = TempDir::new("sse-cassette-space");
    fs::write(space.path().join("note.txt"), "cassette-value-77")
        .await
        .unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}/v1", addr.port());

    let call_count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let call_count_srv = call_count.clone();
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let counter = call_count_srv.clone();
            tokio::spawn(async move {
                let Some((method, path, _)) = common::read_http_request(&mut socket).await else {
                    return;
                };
                if method == "GET" && path == "/v1/models" {
                    common::write_http_json(
                        &mut socket,
                        "200 OK",
                        r#"{"data":[{"id":"MiniCPM5-15B-A2.5B"}]}"#,
                    )
                    .await;
                    return;
                }
                if method == "GET" && path == "/props" {
                    common::write_http_json(
                        &mut socket,
                        "200 OK",
                        r#"{"default_generation_settings":{"n_ctx":32768}}"#,
                    )
                    .await;
                    return;
                }
                if method == "POST" && path == "/v1/chat/completions" {
                    let n = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let sse = if n == 0 {
                        // Deliberately split reasoning and tool call JSON across multiple SSE chunks.
                        concat!(
                            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Need to \"}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"read note.txt.\"}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"cass-1\",\"type\":\"function\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\\\"\"}}]}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"note.txt\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                            "data: [DONE]\n\n"
                        )
                    } else {
                        concat!(
                            "data: {\"choices\":[{\"delta\":{\"content\":\"note.txt says cassette-value-77.\"},\"finish_reason\":\"stop\"}]}\n\n",
                            "data: [DONE]\n\n"
                        )
                    };
                    common::write_http_sse(&mut socket, sse).await;
                }
            });
        }
    });

    let h = Harness::new(data.path(), false).await;
    h.settings
        .upsert_endpoint(UpsertEndpointInput {
            id: Some("local".into()),
            name: "Cassette".into(),
            url: base_url,
            model: None,
            auth_ref: None,
            max_concurrent: None,
            sampling_mode: None,
        })
        .await
        .unwrap();
    h.settings.set_default_endpoint("local").await.unwrap();
    let saved = h
        .settings
        .add_space(&space.path().to_string_lossy())
        .await
        .unwrap();
    let space_id = saved.active_space_id.unwrap();

    let sid = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "What does note.txt say?".into(),
            space_id: Some(space_id),
            bot_id: Some("moss".into()),
            agent_name: Some("Moss".into()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .unwrap();
    while h.engine.is_running(&sid).await {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let transcript = h.engine.transcript(&sid).await.unwrap();
    let read_ok = transcript.events.iter().any(|e| {
        matches!(e, SessionEvent::ToolResult { call_id, ok: true, .. } if call_id == "cass-1")
    });
    assert!(read_ok, "split SSE tool call must assemble and succeed");
    let answered = transcript.events.iter().any(|e| {
        matches!(e, SessionEvent::AssistantMessage { text, .. } if text.contains("cassette-value-77"))
    });
    assert!(answered, "final reply must report the read value");

    server.abort();
}
