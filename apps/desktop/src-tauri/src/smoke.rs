//! The booted-window smoke gate.
//!
//! A unit test can check names and a compiled bundle can be read as bytes, but neither
//! proves the window mounts, a turn runs through the real IPC bridge, and a reload reads
//! the transcript back from disk. `MOSS_SMOKE=1` runs exactly that in the real app under
//! `xvfb-run`: it drives the composer through the DOM, waits for the scripted answer,
//! reloads the webview, and checks the transcript returned. The process exits non-zero
//! with the failing step printed, so CI cannot mistake a missing window for a pass.
//!
//! It is inert unless the environment variable is set.

use std::time::Duration;

use serde_json::Value;
use tauri::{Manager, WebviewWindow};

const POLL: Duration = Duration::from_millis(150);
const STEP_TIMEOUT: Duration = Duration::from_secs(25);
const EVAL_TIMEOUT: Duration = Duration::from_secs(5);

/// Starts the smoke run when `MOSS_SMOKE=1`, otherwise returns immediately.
pub fn maybe_start(app: &tauri::App, scripted: bool) {
    if std::env::var("MOSS_SMOKE").as_deref() != Ok("1") {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("MOSS_SMOKE_FAIL: the main webview window was not created");
        std::process::exit(1);
    };
    tauri::async_runtime::spawn(async move {
        match run_smoke(&window, scripted).await {
            Ok(message) => {
                use std::io::Write;
                println!("MOSS_SMOKE_OK: {message}");
                let _ = std::io::stdout().flush();
                std::process::exit(0);
            }
            Err(error) => {
                use std::io::Write;
                eprintln!("MOSS_SMOKE_FAIL: {error}");
                let _ = std::io::stderr().flush();
                std::process::exit(1);
            }
        }
    });
}

async fn run_smoke(window: &WebviewWindow, scripted: bool) -> Result<String, String> {
    if !scripted {
        return Err("MOSS_SMOKE requires MOSS_SCRIPTED=1 so the turn needs no model server".to_string());
    }

    wait_for(
        window,
        "React mount and app info",
        r#"(() => {
            const shell = document.querySelector('.shell');
            const composer = document.querySelector('textarea[aria-label="Message"]');
            const scriptedChip = Array.from(document.querySelectorAll('.header .chip'))
                .some((node) => (node.textContent || '').includes('scripted turn'));
            return {
                ok: !!shell && !!composer && scriptedChip,
                shell: !!shell,
                composer: !!composer,
                scriptedChip
            };
        })()"#,
        |value| value.get("ok").and_then(Value::as_bool) == Some(true),
    )
    .await?;

    let typed = eval_json(
        window,
        r#"(() => {
            const textarea = document.querySelector('textarea[aria-label="Message"]');
            if (!textarea) return {ok: false, reason: 'composer missing'};
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(textarea, 'smoke turn');
            textarea.dispatchEvent(new Event('input', {bubbles: true}));
            return {ok: true};
        })()"#,
    )
    .await?;
    if typed.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("typing the smoke turn failed: {typed}"));
    }

    wait_for(
        window,
        "enabled Send button",
        r#"(() => {
            const buttons = Array.from(document.querySelectorAll('.composer-actions button'));
            const send = buttons.find((button) => (button.textContent || '').trim() === 'Send');
            return {ok: !!send && !send.disabled, reason: send ? 'disabled' : 'missing'};
        })()"#,
        |value| value.get("ok").and_then(Value::as_bool) == Some(true),
    )
    .await?;

    let clicked = eval_json(
        window,
        r#"(() => {
            const buttons = Array.from(document.querySelectorAll('.composer-actions button'));
            const send = buttons.find((button) => (button.textContent || '').trim() === 'Send');
            if (!send || send.disabled) return {ok: false, reason: 'Send was not ready'};
            send.click();
            return {ok: true};
        })()"#,
    )
    .await?;
    if clicked.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(format!("sending the smoke turn failed: {clicked}"));
    }

    wait_for(
        window,
        "scripted turn answer",
        r#"(() => {
            const bubbles = Array.from(document.querySelectorAll('.bubble-agent'))
                .map((node) => node.textContent || '');
            const buttons = Array.from(document.querySelectorAll('.composer-actions button'))
                .map((button) => (button.textContent || '').trim());
            const running = buttons.includes('Stop');
            const answered = bubbles.some((text) => text.includes('the second one says'));
            return {
                ok: answered && !running,
                answered,
                running,
                bubbles: bubbles.map((text) => text.slice(0, 160))
            };
        })()"#,
        |value| value.get("ok").and_then(Value::as_bool) == Some(true),
    )
    .await?;

    window
        .reload()
        .map_err(|error| format!("reloading the webview failed: {error}"))?;

    wait_for(
        window,
        "transcript restored after reload",
        r#"(() => {
            const shell = document.querySelector('.shell');
            const composer = document.querySelector('textarea[aria-label="Message"]');
            const bubbles = Array.from(document.querySelectorAll('.bubble-agent'))
                .map((node) => node.textContent || '');
            const users = Array.from(document.querySelectorAll('.bubble-user'))
                .map((node) => node.textContent || '');
            const answered = bubbles.some((text) => text.includes('the second one says'));
            const asked = users.some((text) => text.includes('smoke turn'));
            return {
                ok: !!shell && !!composer && answered && asked,
                mounted: !!shell && !!composer,
                answered,
                asked,
                bubbles: bubbles.map((text) => text.slice(0, 160)),
                users
            };
        })()"#,
        |value| value.get("ok").and_then(Value::as_bool) == Some(true),
    )
    .await?;

    Ok("React mounted, a scripted turn ran through the bridge, and reload restored the transcript".to_string())
}

async fn wait_for(
    window: &WebviewWindow,
    label: &str,
    script: &str,
    accept: impl Fn(&Value) -> bool,
) -> Result<Value, String> {
    let deadline = tokio::time::Instant::now() + STEP_TIMEOUT;
    loop {
        let last = match eval_json(window, script).await {
            Ok(value) => {
                if accept(&value) {
                    return Ok(value);
                }
                value
            }
            Err(error) => Value::String(error),
        };
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("timed out waiting for {label}; last result: {last}"));
        }
        tokio::time::sleep(POLL).await;
    }
}

async fn eval_json(window: &WebviewWindow, script: &str) -> Result<Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let sender = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    window
        .eval_with_callback(script.to_string(), move |result| {
            if let Ok(mut guard) = sender.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(result);
                }
            }
        })
        .map_err(|error| format!("evaluating DOM script failed: {error}"))?;
    let raw = tokio::time::timeout(EVAL_TIMEOUT, rx)
        .await
        .map_err(|_| "DOM script result timed out".to_string())?
        .map_err(|_| "DOM script result channel closed".to_string())?;
    serde_json::from_str(&raw)
        .map_err(|error| format!("DOM script returned non-JSON ({error}): {raw}"))
}
