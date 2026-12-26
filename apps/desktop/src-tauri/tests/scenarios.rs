//! The failures a session actually produced, driven through the real engine.
//!
//! Every test here is named after a turn that went wrong once and cost somebody an
//! afternoon to find: a search engine that answers with a bot challenge, a model that
//! rewords the same failing question eight times, a turn that spends its step budget and
//! says nothing. They run against the real turn machine, the real tools and the real
//! stores, with only the model replaced by a script — no network, no model server, and no
//! dependence on what any search engine does on the day.
//!
//! The rule for writing one of these: assert the app's duty, not the model's manners. A
//! model that proposes a nonsense call is a finding to record, not a check to weaken.

mod common;

use std::collections::HashMap;

use common::{Harness, MockReply, MockServer, TempDir};
use moss_agent_lib::engine::team::DelegationInput;
use moss_agent_lib::engine::turn::StartTurnInput;
use moss_agent_lib::plugins::web::WEB_PLUGIN_NAME;
use moss_agent_lib::protocol::{
    turn_mode_of, BudgetSettings, PluginPreference, SessionEvent, SessionKind, TurnMode,
};
use moss_agent_lib::store::bots::{CreateBotInput, UpdateBotPatch};
use moss_agent_lib::store::settings::{SettingsPatch, UpsertEndpointInput};
use serde_json::json;
use tokio::fs;
use tokio_util::sync::CancellationToken;

/// A search endpoint that cannot answer.
///
/// A loopback address, refused by the web plugin's own guard before a request leaves the
/// machine: the failure is immediate, identical on every run, and needs no network. That is
/// the shape a blocked engine has from the turn's point of view — a tool that answers with
/// a reason instead of results.
const DEAD_SEARCH_ENDPOINT: &str = "http://127.0.0.1:9/search?q={query}";

/// A throwaway install with a mock model behind it and one Space to work in.
async fn ready(prefix: &str) -> (TempDir, TempDir, MockServer, Harness, String) {
    let data = TempDir::new(prefix);
    let space = TempDir::new(&format!("{prefix}-space"));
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
    (data, space, mock, h, space_id)
}

/// Turns the web plugin on for the bot that runs the turn, pointed somewhere it cannot reach.
///
/// Two gates stand in front of a plugin tool and both are the app's: the person enables the
/// plugin in Settings, and the bot names it. A test that sets only one proves the turn has
/// no `web_search` rather than anything about searching.
async fn enable_web_plugin_at(h: &Harness, endpoint: &str) {
    let mut prefs = HashMap::new();
    prefs.insert(
        WEB_PLUGIN_NAME.to_string(),
        PluginPreference {
            enabled: true,
            approved: None,
            fingerprint: None,
            config: Some(HashMap::from([(
                "searchEndpoint".to_string(),
                json!(endpoint),
            )])),
        },
    );
    h.settings
        .save(SettingsPatch {
            plugins: Some(prefs),
            ..Default::default()
        })
        .await
        .expect("enable plugin-web");
    h.bots
        .update(
            "moss",
            UpdateBotPatch {
                name: None,
                role: None,
                avatar: None,
                instructions: None,
                is_main: None,
                default_space_id: None,
                endpoint_id: None,
                sampling_mode: None,
                permission_preset: None,
                enabled_plugins: Some(vec![
                    "plugin-team".to_string(),
                    WEB_PLUGIN_NAME.to_string(),
                ]),
                budgets: None,
                archived: None,
            },
        )
        .await
        .expect("let the bot use plugin-web");
    h.plugins.reconcile(false).await;
}

fn text_of(event: &SessionEvent) -> String {
    match event {
        SessionEvent::ToolResult { result, .. } => match result.as_str() {
            Some(s) => s.to_string(),
            None => result.to_string(),
        },
        _ => String::new(),
    }
}

/// Every result the turn recorded for one tool, in order.
fn results_for<'a>(events: &'a [SessionEvent], tool: &str) -> Vec<&'a SessionEvent> {
    events
        .iter()
        .filter(|e| matches!(e, SessionEvent::ToolResult { tool: t, .. } if t == tool))
        .collect()
}

fn answered(events: &[SessionEvent]) -> bool {
    events.iter().any(|e| {
        matches!(e, SessionEvent::AssistantMessage { text, .. } if !text.trim().is_empty())
    })
}

fn completed(events: &[SessionEvent]) -> bool {
    events
        .iter()
        .any(|e| matches!(e, SessionEvent::TurnCompleted { .. }))
}

fn failed(events: &[SessionEvent]) -> Option<String> {
    events.iter().find_map(|e| match e {
        SessionEvent::TurnFailed { message, .. } => Some(message.clone()),
        _ => None,
    })
}

async fn run(h: &Harness, space_id: &str, text: &str) -> (String, Vec<SessionEvent>) {
    let sid = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: text.to_string(),
            space_id: Some(space_id.to_string()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start turn");
    let transcript = h.engine.transcript(&sid).await.expect("transcript");
    (sid, transcript.events)
}

/// Wait for a turn to finish, since a started turn returns once it parks or ends.
async fn settle(h: &Harness, sid: &str) -> Vec<SessionEvent> {
    for _ in 0..200 {
        if !h.engine.is_running(sid).await {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    h.engine
        .transcript(sid)
        .await
        .expect("transcript after the turn")
        .events
}

/// The session from 2026-12-16, in four calls instead of twelve.
///
/// Asked for lyrics the search engine would not answer for, the model reworded the same
/// question eight times, guessed two URLs, and the turn died on its step budget with
/// nothing said. The app's duty is not to make the model wiser; it is to stop the fourth
/// call and let the turn answer with what it has.
#[tokio::test]
async fn a_search_that_keeps_failing_is_taken_away_and_the_turn_still_answers() {
    let (data, _space, mock, h, space_id) = ready("stuck-search").await;
    let _keep = &data;
    enable_web_plugin_at(&h, DEAD_SEARCH_ENDPOINT).await;

    for (i, query) in [
        "Cleo Sol Self lyrics",
        "Cleo Sol \"Self\" lyrics song",
        "Cleo Sol Self lyrics Middle album 2020",
        "Cleo Sol lyrics",
    ]
    .iter()
    .enumerate()
    {
        mock.enqueue(MockReply::ToolCalls {
            reasoning: Some(format!("Search again for {query}.")),
            calls: vec![(
                format!("call_search_{i}"),
                "web_search".to_string(),
                json!({ "query": query }),
            )],
        })
        .await;
    }
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Search is refused from this machine, so I have no lyrics to read.".to_string(),
    })
    .await;

    let (sid, _) = run(&h, &space_id, "can you get lyrics to those and save them too").await;
    let events = settle(&h, &sid).await;

    let results = results_for(&events, "web_search");
    assert_eq!(
        results.len(),
        4,
        "the model asked four times, so four results are owed: {results:#?}"
    );
    for (i, result) in results.iter().take(3).enumerate() {
        assert!(
            !text_of(result).contains("has failed"),
            "call {i} was the attempt the model is allowed to make: {}",
            text_of(result)
        );
    }
    let fourth = text_of(results[3]);
    assert!(
        fourth.contains("web_search has failed 3 times"),
        "the fourth call is refused, and the sentence says how many times it failed: {fourth}"
    );
    assert!(
        fourth.contains("Do not call it again in this turn"),
        "it also says what to do instead: {fourth}"
    );
    assert!(
        fourth.contains("web_search failed:") || fourth.contains("Refused"),
        "and quotes the reason the tool gave, so the model is not guessing: {fourth}"
    );

    assert!(
        answered(&events),
        "a turn that could not search still owes an answer: {events:#?}"
    );
    assert!(completed(&events), "and it ended as an answer, not a failure");
}

/// A tool that works is never taken away, even after it failed twice.
///
/// The counter is about a tool being stuck, not about a model being unlucky: a read that
/// works says the tool is usable for this turn, so its failures start over.
#[tokio::test]
async fn a_tool_that_starts_working_keeps_its_failures_from_counting() {
    let (data, space, mock, h, space_id) = ready("tool-recovers").await;
    let _keep = &data;
    fs::write(space.path().join("real.txt"), "the line that is there\n")
        .await
        .expect("write fixture");

    for (i, path) in ["nope1.txt", "nope2.txt", "real.txt", "nope3.txt", "nope4.txt"]
        .iter()
        .enumerate()
    {
        mock.enqueue(MockReply::ToolCalls {
            reasoning: Some(format!("Read {path}.")),
            calls: vec![(
                format!("call_read_{i}"),
                "read_file".to_string(),
                json!({ "path": path }),
            )],
        })
        .await;
    }
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Only real.txt was there.".to_string(),
    })
    .await;

    let (sid, _) = run(&h, &space_id, "read the four files").await;
    let events = settle(&h, &sid).await;

    let results = results_for(&events, "read_file");
    assert_eq!(results.len(), 5, "all five reads ran: the tool kept working");
    assert!(
        results
            .iter()
            .all(|r| !text_of(r).contains("has failed")),
        "no read is refused, because the third one worked: {results:#?}"
    );
}

/// The same failure one step later: a turn that spends its step budget says nothing.
///
/// The person asks for lyrics, gets tool rows, and is handed "It ran out of model steps".
/// The turn already had an answer in its log — the failing one had fetched one of the two
/// pages and never said so — so the app asks once more, without tools, for the answer it is
/// holding.
#[tokio::test]
async fn a_turn_that_runs_out_of_steps_answers_with_what_it_has() {
    let (data, _space, mock, h, space_id) = ready("steps-budget").await;
    let _keep = &data;
    h.settings
        .save(SettingsPatch {
            budgets: Some(BudgetSettings {
                max_steps: Some(2),
                ..Default::default()
            }),
            ..Default::default()
        })
        .await
        .expect("set a small step budget");

    // Two requests within budget; the third round hits the step ceiling before calling the model.
    for i in 0..2 {
        mock.enqueue(MockReply::ToolCalls {
            reasoning: Some("Look in the folder again.".to_string()),
            calls: vec![(
                format!("call_list_{i}"),
                "list_dir".to_string(),
                json!({ "path": "." }),
            )],
        })
        .await;
    }
    // The request the app makes for the answer, with no tools offered.
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "The folder holds one file. I ran out of steps before saving anything."
            .to_string(),
    })
    .await;

    let (sid, _) = run(&h, &space_id, "get the lyrics and save them").await;
    let events = settle(&h, &sid).await;

    let said: Vec<String> = events
        .iter()
        .filter_map(|e| match e {
            SessionEvent::AssistantMessage { text, .. } if !text.is_empty() => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        said,
        vec!["The folder holds one file. I ran out of steps before saving anything."],
        "the turn answered with what it had: {events:#?}"
    );
    let tool_thoughts: usize = events
        .iter()
        .filter(|e| {
            matches!(
                e,
                SessionEvent::AssistantMessage {
                    text,
                    reasoning: Some(_),
                    reasoning_ms: Some(_),
                    ..
                } if text.is_empty()
            )
        })
        .count();
    assert_eq!(
        tool_thoughts, 2,
        "reasoning and reasoning_ms should be preserved on tool-calling steps (Invariant 4)"
    );
    assert!(completed(&events), "an answered turn is a completed turn");
    assert_eq!(
        failed(&events),
        None,
        "the harness sentence is not the only thing the person gets"
    );
    assert_eq!(
        results_for(&events, "list_dir").len(),
        2,
        "the third call was over budget, so it never ran"
    );
}

/// The rescue the silent turn already had, still working after the two were made one.
///
/// A response with no words in it is asked once more with its own reasoning handed back.
/// The two rescues share one request builder now, so this is the check that sharing it did
/// not break the older one.
#[tokio::test]
async fn a_silent_turn_is_asked_once_more_and_the_answer_is_stored() {
    let (data, _space, mock, h, space_id) = ready("silent-turn").await;
    let _keep = &data;

    mock.enqueue(MockReply::Message {
        reasoning: Some("The folder is empty, so say exactly that.".to_string()),
        content: "   ".to_string(),
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "The folder is empty.".to_string(),
    })
    .await;

    let (sid, _) = run(&h, &space_id, "what is in the folder?").await;
    let events = settle(&h, &sid).await;

    let said: Vec<String> = events
        .iter()
        .filter_map(|e| match e {
            SessionEvent::AssistantMessage { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(said, vec!["The folder is empty.".to_string()]);
    assert!(completed(&events));
}

/// A tool failure is a result the model reads, not an exception that ends the turn.
///
/// The sentence a refused path produces has to reach the model, because the next thing the
/// model does is decide whether to try a different path — and a turn that died on the
/// refusal would answer nothing.
#[tokio::test]
async fn a_refused_path_is_a_result_the_model_can_read_and_move_on_from() {
    let (data, _space, mock, h, space_id) = ready("refused-path").await;
    let _keep = &data;

    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("Try to read outside the Space.".to_string()),
        calls: vec![(
            "call_escape".to_string(),
            "read_file".to_string(),
            json!({ "path": "../outside.txt" }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "That path is outside the folder you gave me.".to_string(),
    })
    .await;

    let (sid, _) = run(&h, &space_id, "read ../outside.txt").await;
    let events = settle(&h, &sid).await;

    let results = results_for(&events, "read_file");
    assert_eq!(results.len(), 1);
    assert!(
        !text_of(results[0]).is_empty(),
        "a refusal carries its reason: {results:#?}"
    );
    assert!(
        answered(&events),
        "the turn went on and answered after the refusal"
    );
}

/// A plan the person asked to see must not be carried out by a specialist it never mentions.
///
/// `delegate_work` is not a writing tool, so Plan mode left it in the request, and the turn
/// it starts is a conversation of its own whose log says nothing about the mode the person
/// chose — the child was offered `write_file` and could change the file while the transcript
/// said a plan was being written. The fix is that a delegation inherits Plan from the
/// parent's own log: the mode is stored there per turn, so the child reads the same answer a
/// resumed turn would.
#[tokio::test]
async fn a_plan_turn_does_not_change_files_through_a_specialist() {
    let (data, _space, mock, h, space_id) = ready("plan-delegation").await;
    let _keep = &data;

    h.bots
        .create(CreateBotInput {
            id: Some("scribe".to_string()),
            name: "Scribe".to_string(),
            role: Some("Writes and edits files on request.".to_string()),
            avatar: None,
            instructions: None,
            is_main: Some(false),
            default_space_id: None,
            endpoint_id: None,
            sampling_mode: None,
            permission_preset: None,
            enabled_plugins: Some(vec!["plugin-team".to_string()]),
            budgets: None,
        })
        .await
        .expect("create the specialist");

    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Plan: hand the file to Scribe.".to_string(),
    })
    .await;
    let parent = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Plan how to write notes.md".to_string(),
            space_id: Some(space_id.clone()),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Plan),
        })
        .await
        .expect("start the plan turn");
    settle(&h, &parent).await;

    let requests_before = mock.recorded_requests.lock().await.len();
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "I would write notes.md with the three lines you asked for.".to_string(),
    })
    .await;
    let res = h
        .team
        .delegate_work(DelegationInput {
            from_bot_id: "moss".to_string(),
            to_bot_id: "scribe".to_string(),
            task: "Write notes.md in the space.".to_string(),
            context: None,
            parent_session_id: parent.clone(),
            parent_call_id: "call_plan_delegate".to_string(),
            space_id: Some(space_id.clone()),
            cancel: CancellationToken::new(),
        })
        .await;
    assert!(res.ok, "delegation failed: {}", res.reply);

    let listed = h.sessions.list().await;
    let child = listed
        .iter()
        .find(|s| matches!(s.kind, Some(SessionKind::Delegation)))
        .expect("the delegated conversation is listed");
    let child_events = h
        .engine
        .transcript(&child.id)
        .await
        .expect("read the delegated conversation")
        .events;
    assert_eq!(
        turn_mode_of(&child_events),
        TurnMode::Plan,
        "a plan turn's specialist is bound by the plan too"
    );

    let requests = mock.recorded_requests.lock().await;
    let child_request = &requests[requests_before];
    let offered: Vec<&str> = child_request["tools"]
        .as_array()
        .expect("the child request carries tools")
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert!(
        offered.contains(&"read_file"),
        "a plan-bound specialist can still read: {offered:?}"
    );
    for writing in ["write_file", "edit_file", "delete_file", "move_file"] {
        assert!(
            !offered.contains(&writing),
            "{writing} was offered to the specialist of a plan turn: {offered:?}"
        );
    }
}

/// Regression test for the multi-turn-correction baseline finding:
/// when a model emits two gated edit_file calls in sequential steps of the same turn,
/// resuming the second approval must NOT re-execute the first already-answered call_id.
#[tokio::test]
async fn sequential_gated_edits_each_produce_one_tool_result() {
    let (_data, space, mock, h, space_id) = ready("sequential-edits").await;
    let config = space.path().join("config.toml");
    fs::write(&config, "timeout = 30\nretries = 2\n")
        .await
        .expect("write config.toml");

    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("Update timeout first.".to_string()),
        calls: vec![(
            "call_timeout".to_string(),
            "edit_file".to_string(),
            json!({
                "path": "config.toml",
                "find": "timeout = 30",
                "replace": "timeout = 60"
            }),
        )],
    })
    .await;
    mock.enqueue(MockReply::ToolCalls {
        reasoning: Some("Now update retries.".to_string()),
        calls: vec![(
            "call_retries".to_string(),
            "edit_file".to_string(),
            json!({
                "path": "config.toml",
                "find": "retries = 2",
                "replace": "retries = 5"
            }),
        )],
    })
    .await;
    mock.enqueue(MockReply::Message {
        reasoning: None,
        content: "Updated both timeout and retries.".to_string(),
    })
    .await;

    let sid = h
        .engine
        .start(StartTurnInput {
            session_id: None,
            text: "Update config.toml so timeout = 60 and retries = 5.".to_string(),
            space_id: Some(space_id),
            bot_id: Some("moss".to_string()),
            agent_name: Some("Moss".to_string()),
            session_meta: None,
            skip_user_message: false,
            mode: Some(TurnMode::Normal),
        })
        .await
        .expect("start turn");

    loop {
        while h.engine.is_running(&sid).await {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let transcript = h.engine.transcript(&sid).await.expect("read transcript");
        if let Some(gate) = transcript.pending_gates.first() {
            h.engine
                .approve(&sid, &gate.call_id, true)
                .await
                .expect("approve gate");
            continue;
        }
        break;
    }

    let final_events = h
        .engine
        .transcript(&sid)
        .await
        .expect("final transcript")
        .events;
    for cid in ["call_timeout", "call_retries"] {
        let matching: Vec<_> = final_events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::ToolResult { call_id, ok, .. } if call_id == cid => Some(*ok),
                _ => None,
            })
            .collect();
        assert_eq!(
            matching,
            vec![true],
            "expected exactly one successful tool.result for {cid}, got {matching:?}"
        );
    }

    let after = fs::read_to_string(&config).await.expect("read config.toml");
    assert_eq!(after, "timeout = 60\nretries = 5\n");
}

