use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use regex::Regex;
use serde_json::json;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use crate::tools::contract::{ToolDefinition, ToolOutcome};
use crate::tools::limits::read_limit_bytes;

pub const SHELL_PLUGIN_NAME: &str = "plugin-shell";
const DEFAULT_TIMEOUT_SECONDS: u64 = 30;
const MIN_TIMEOUT_SECONDS: u64 = 1;
const MAX_TIMEOUT_SECONDS: u64 = 120;
const MAX_OUTPUT_BYTES: usize = 32_768;
const MIN_OUTPUT_BYTES: usize = 2_048;

pub fn sanitize_shell_env() -> HashMap<String, String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE)(?:$|_)|^(?:AWS|OPENAI|ANTHROPIC|GEMINI|GOOGLE_APPLICATION|DISCORD|SLACK|TELEGRAM|FIREBASE|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN)").unwrap()
    });
    std::env::vars()
        .filter(|(k, _)| !re.is_match(k))
        .collect()
}

pub struct ShellRunResult {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub aborted: bool,
    pub stdout: String,
    pub stderr: String,
    pub truncated_bytes: usize,
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    budget: Arc<tokio::sync::Mutex<(usize, usize)>>,
) -> Vec<u8> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut guard = budget.lock().await;
                let remaining = guard.0.saturating_sub(guard.1);
                if remaining == 0 {
                    // Track omitted bytes
                    out.shrink_to_fit();
                    break;
                }
                let take = n.min(remaining);
                out.extend_from_slice(&chunk[..take]);
                guard.1 += take;
                if take < n {
                    // Overflowed cap
                    break;
                }
            }
        }
    }
    out
}

pub async fn run_shell_command(
    command: &str,
    cwd: &str,
    timeout_ms: u64,
    max_bytes: usize,
    cancel: &CancellationToken,
) -> Result<ShellRunResult, String> {
    if cancel.is_cancelled() {
        return Ok(ShellRunResult {
            exit_code: None,
            timed_out: false,
            aborted: true,
            stdout: String::new(),
            stderr: String::new(),
            truncated_bytes: 0,
        });
    }

    #[cfg(windows)]
    let mut cmd = {
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        let mut c = Command::new(comspec);
        c.args(["/d", "/s", "/c", command]);
        c
    };

    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", command]);
        unsafe {
            c.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        c
    };

    cmd.current_dir(cwd)
        .env_clear()
        .envs(sanitize_shell_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let budget = Arc::new(tokio::sync::Mutex::new((max_bytes, 0usize)));

    let out_task = tokio::spawn({
        let b = budget.clone();
        async move {
            match stdout_pipe {
                Some(r) => read_capped(r, b).await,
                None => Vec::new(),
            }
        }
    });
    let err_task = tokio::spawn({
        let b = budget.clone();
        async move {
            match stderr_pipe {
                Some(r) => read_capped(r, b).await,
                None => Vec::new(),
            }
        }
    });

    let kill_tree = |pid_opt: Option<u32>| {
        if let Some(p) = pid_opt {
            #[cfg(unix)]
            unsafe {
                libc::killpg(p as libc::pid_t, libc::SIGKILL);
            }
            #[cfg(not(unix))]
            let _ = p;
        }
    };

    let mut timed_out = false;
    let mut aborted = false;

    let status = tokio::select! {
        _ = cancel.cancelled() => {
            aborted = true;
            kill_tree(pid);
            let _ = child.kill().await;
            child.wait().await.ok()
        }
        _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => {
            timed_out = true;
            kill_tree(pid);
            let _ = child.kill().await;
            child.wait().await.ok()
        }
        res = child.wait() => res.ok(),
    };

    let stdout_bytes = out_task.await.unwrap_or_default();
    let stderr_bytes = err_task.await.unwrap_or_default();
    let total_used = budget.lock().await.1;
    let truncated_bytes = if total_used >= max_bytes { 1 } else { 0 };

    Ok(ShellRunResult {
        exit_code: status.and_then(|s| s.code()),
        timed_out,
        aborted,
        stdout: String::from_utf8_lossy(&stdout_bytes).to_string(),
        stderr: String::from_utf8_lossy(&stderr_bytes).to_string(),
        truncated_bytes,
    })
}

pub fn shell_tool() -> ToolDefinition {
    ToolDefinition {
        name: "run_command".to_string(),
        description: "Run a shell command starting in the active Space folder (for example tests, linters, or git status). It runs with your user account's access to the host, not confined to the Space. Every command requires explicit user approval before running and is bounded by a timeout and output cap.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "The shell command to run inside the active Space folder."
                },
                "timeoutSeconds": {
                    "type": "number",
                    "description": "Maximum seconds to allow before terminating the command (default 30, max 120)."
                }
            },
            "required": ["command"]
        }),
        requires_workspace: true,
        needs_approval: Some(Arc::new(|_, _| Box::pin(async { true }))),
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                if ctx.workspace_root.is_empty() {
                    return ToolOutcome::failed(
                        "run_command requires an active Space folder. Choose or add a Space first.",
                    );
                }
                let command = args
                    .get("command")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if command.is_empty() {
                    return ToolOutcome::failed("run_command requires a non-empty command.");
                }
                let raw_timeout = args
                    .get("timeoutSeconds")
                    .and_then(|v| v.as_f64())
                    .filter(|f| f.is_finite())
                    .map(|f| f.round() as u64)
                    .unwrap_or(DEFAULT_TIMEOUT_SECONDS);
                let timeout_seconds = raw_timeout.clamp(MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS);
                let max_bytes = read_limit_bytes(ctx.context_tokens).clamp(MIN_OUTPUT_BYTES, MAX_OUTPUT_BYTES);

                match run_shell_command(
                    command,
                    &ctx.workspace_root,
                    timeout_seconds * 1000,
                    max_bytes,
                    &ctx.cancel,
                )
                .await
                {
                    Ok(res) => {
                        let mut parts = Vec::new();
                        if !res.stdout.is_empty() {
                            parts.push(res.stdout.trim_end().to_string());
                        }
                        if !res.stderr.is_empty() {
                            parts.push(format!("[stderr]\n{}", res.stderr.trim_end()));
                        }
                        if res.truncated_bytes > 0 {
                            parts.push(
                                "[output truncated to fit the context window]".to_string(),
                            );
                        }
                        let mut body = parts.join("\n").trim().to_string();
                        if body.is_empty() {
                            body = "(no output)".to_string();
                        }
                        if res.aborted {
                            return ToolOutcome::failed(format!("Command stopped by user.\n{body}"));
                        }
                        if res.timed_out {
                            return ToolOutcome::failed(format!(
                                "Command timed out after {timeout_seconds}s.\n{body}"
                            ));
                        }
                        if res.exit_code != Some(0) {
                            let code = res
                                .exit_code
                                .map(|c| c.to_string())
                                .unwrap_or_else(|| "unknown".to_string());
                            return ToolOutcome::failed(format!("Command exited with code {code}.\n{body}"));
                        }
                        ToolOutcome::ok(body)
                    }
                    Err(err) => ToolOutcome::failed(format!("Could not start command: {err}")),
                }
            })
        }),
    }
}
