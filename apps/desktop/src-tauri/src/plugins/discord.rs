use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

use crate::protocol::{ChannelAdapterInfo, ChannelAdapterStatus, ChannelBinding};

pub const DISCORD_PLUGIN_NAME: &str = "plugin-discord";
const DISCORD_API_BASE: &str = "https://discord.com/api/v10";
const DISCORD_MAX_CHARS: usize = 2000;
const DISCORD_INTENTS: u64 = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
const DISCORD_HTTP_TIMEOUT_SECS: u64 = 15;
const DISCORD_MAX_RETRY_AFTER_SECS: f64 = 30.0;

pub fn classify_gateway_close(code: u16) -> Option<&'static str> {
    match code {
        4004 => Some(
            "Discord authentication failed (code 4004): check that your bot token is valid and not revoked.",
        ),
        4010 => Some("Discord rejected the shard configuration (code 4010)."),
        4011 => Some("Discord requires sharding for this bot (code 4011)."),
        4012 => Some("Discord rejected the gateway API version (code 4012)."),
        4013 => Some("Discord rejected the gateway intents configuration (code 4013)."),
        4014 => Some(
            "Discord disallowed required intents (code 4014): enable the Message Content Intent for your bot in the Discord Developer Portal.",
        ),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub struct ChannelInboundMessage {
    pub channel_id: String,
    pub sender_id: String,
    pub sender_name: Option<String>,
    pub text: String,
    pub message_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ChannelDispatchResult {
    pub handled: bool,
    pub reply_text: Option<String>,
    pub waiting_for_approval: bool,
}

pub type ChannelInboundHandler = Arc<
    dyn Fn(ChannelBinding, ChannelInboundMessage) -> Pin<Box<dyn Future<Output = ChannelDispatchResult> + Send>>
        + Send
        + Sync,
>;

pub fn is_sender_allowed(
    binding: &ChannelBinding,
    sender_id: &str,
    channel_id: Option<&str>,
) -> bool {
    if binding.allowed_sender_ids.is_empty() {
        return false;
    }
    if !binding.allowed_sender_ids.iter().any(|id| id == sender_id) {
        return false;
    }
    if let Some(ref allowed_channels) = binding.allowed_channel_ids {
        if !allowed_channels.is_empty() {
            let Some(cid) = channel_id else { return false };
            if !allowed_channels.iter().any(|c| c == cid) {
                return false;
            }
        }
    }
    true
}

pub fn chunk_discord_message(text: &str) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.chars().count() <= DISCORD_MAX_CHARS {
        return vec![trimmed.to_string()];
    }

    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut open_fence: Option<String> = None;

    let flush = |current: &mut String, open_fence: &Option<String>, chunks: &mut Vec<String>| {
        if current.trim().is_empty() {
            return;
        }
        let closing = if open_fence.is_some() { "\n```" } else { "" };
        chunks.push(format!("{current}{closing}").trim_end().to_string());
        *current = match open_fence {
            Some(f) => format!("{f}\n"),
            None => String::new(),
        };
    };

    for raw_line in trimmed.split('\n') {
        let safe_budget = (DISCORD_MAX_CHARS - 16).max(64);
        let chars: Vec<char> = raw_line.chars().collect();
        let parts: Vec<String> = if chars.len() > safe_budget {
            chars.chunks(safe_budget).map(|c| c.iter().collect()).collect()
        } else {
            vec![raw_line.to_string()]
        };

        for line in parts {
            let reserve = if open_fence.is_some() { 4 } else { 0 };
            let next_len = if current.is_empty() {
                line.chars().count()
            } else {
                current.chars().count() + 1 + line.chars().count()
            };
            if next_len + reserve > DISCORD_MAX_CHARS && !current.is_empty() {
                flush(&mut current, &open_fence, &mut chunks);
            }
            if current.is_empty() {
                current = line.clone();
            } else {
                current.push('\n');
                current.push_str(&line);
            }
            let t = line.trim();
            if t.starts_with("```") {
                if open_fence.is_some() {
                    open_fence = None;
                } else {
                    open_fence = Some(t.to_string());
                }
            }
        }
    }

    if !current.trim().is_empty() {
        let closing = if open_fence.is_some() { "\n```" } else { "" };
        chunks.push(format!("{current}{closing}").trim_end().to_string());
    }
    chunks
}

#[derive(Deserialize)]
struct GatewayBotResp {
    url: Option<String>,
}

#[derive(Deserialize)]
struct DiscordGatewayPayload {
    op: i64,
    t: Option<String>,
    s: Option<i64>,
    d: Option<Value>,
}

#[derive(Deserialize)]
struct DiscordAuthor {
    id: Option<String>,
    username: Option<String>,
    bot: Option<bool>,
}

#[derive(Deserialize)]
struct DiscordMessageCreate {
    id: Option<String>,
    channel_id: Option<String>,
    content: Option<String>,
    author: Option<DiscordAuthor>,
}

pub struct DiscordRuntime {
    status: Arc<Mutex<ChannelAdapterStatus>>,
    cancel: Arc<Mutex<Option<CancellationToken>>>,
    bindings: Arc<Mutex<Vec<ChannelBinding>>>,
    handler: Arc<Mutex<Option<ChannelInboundHandler>>>,
    registered: Arc<Mutex<bool>>,
}

impl Default for DiscordRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl DiscordRuntime {
    pub fn new() -> Self {
        Self {
            status: Arc::new(Mutex::new(ChannelAdapterStatus {
                state: "stopped".to_string(),
                attempts: None,
                last_error: None,
            })),
            cancel: Arc::new(Mutex::new(None)),
            bindings: Arc::new(Mutex::new(Vec::new())),
            handler: Arc::new(Mutex::new(None)),
            registered: Arc::new(Mutex::new(false)),
        }
    }

    pub async fn set_registered(&self, reg: bool) {
        *self.registered.lock().await = reg;
        if !reg {
            self.stop().await;
        }
    }

    pub async fn set_bindings(&self, bindings: Vec<ChannelBinding>) {
        *self.bindings.lock().await = bindings;
    }

    pub async fn set_handler(&self, handler: ChannelInboundHandler) {
        *self.handler.lock().await = Some(handler);
    }

    pub async fn is_running(&self) -> bool {
        self.cancel.lock().await.is_some()
    }

    pub async fn list_adapters(&self) -> Vec<ChannelAdapterInfo> {
        if !*self.registered.lock().await {
            return Vec::new();
        }
        let running = self.is_running().await;
        let status = self.status.lock().await.clone();
        vec![ChannelAdapterInfo {
            adapter_type: "discord".to_string(),
            label: "Discord".to_string(),
            plugin_name: DISCORD_PLUGIN_NAME.to_string(),
            running,
            status: Some(status),
        }]
    }

    pub async fn start(&self, token: String) -> Result<(), String> {
        if self.cancel.lock().await.is_some() {
            return Ok(());
        }
        if token.trim().is_empty() {
            return Err("Discord bot token is not configured.".to_string());
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(DISCORD_HTTP_TIMEOUT_SECS))
            .build()
            .map_err(|e| e.to_string())?;
        let gw_res = client
            .get(format!("{DISCORD_API_BASE}/gateway/bot"))
            .header("authorization", format!("Bot {token}"))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let gw_res = if gw_res.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let delay = retry_after_duration(gw_res.text().await.ok().as_deref());
            tokio::time::sleep(delay.min(Duration::from_secs(10))).await;
            client
                .get(format!("{DISCORD_API_BASE}/gateway/bot"))
                .header("authorization", format!("Bot {token}"))
                .send()
                .await
                .map_err(|e| e.to_string())?
        } else {
            gw_res
        };
        if !gw_res.status().is_success() {
            let msg = format!("Discord gateway lookup failed (HTTP {}).", gw_res.status().as_u16());
            *self.status.lock().await = ChannelAdapterStatus {
                state: "error".to_string(),
                attempts: None,
                last_error: Some(msg.clone()),
            };
            return Err(msg);
        }
        let gw_data: GatewayBotResp = gw_res.json().await.map_err(|e| e.to_string())?;
        let gateway_base = gw_data
            .url
            .unwrap_or_else(|| "wss://gateway.discord.gg".to_string());

        let cancel = CancellationToken::new();
        *self.cancel.lock().await = Some(cancel.clone());

        let status_ref = self.status.clone();
        let cancel_slot = self.cancel.clone();
        let bindings_ref = self.bindings.clone();
        let handler_ref = self.handler.clone();

        tokio::spawn(async move {
            let mut session_id: Option<String> = None;
            let mut last_seq: Option<i64> = None;
            let mut resume_base: Option<String> = None;
            let mut attempts = 0u32;

            while !cancel.is_cancelled() {
                let base = if session_id.is_some() && last_seq.is_some() {
                    resume_base.as_deref().unwrap_or(&gateway_base)
                } else {
                    &gateway_base
                };
                let ws_url = format!("{}/?v=10&encoding=json", base.trim_end_matches('/'));
                *status_ref.lock().await = ChannelAdapterStatus {
                    state: "connecting".to_string(),
                    attempts: if attempts > 0 { Some(attempts) } else { None },
                    last_error: None,
                };

                let Ok((ws_stream, _)) = tokio_tungstenite::connect_async(&ws_url).await else {
                    attempts += 1;
                    let delay = 1000u64.saturating_mul(2u64.saturating_pow((attempts - 1).min(5))).min(30_000);
                    *status_ref.lock().await = ChannelAdapterStatus {
                        state: "reconnecting".to_string(),
                        attempts: Some(attempts),
                        last_error: Some("Failed to connect to Discord gateway.".to_string()),
                    };
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(Duration::from_millis(delay)) => continue,
                    }
                };

                let (mut write, mut read) = ws_stream.split();
                let mut heartbeat_ms = 41_250u64;
                let mut hb_interval = tokio::time::interval(Duration::from_millis(heartbeat_ms));
                let mut hb_started = false;
                let mut awaiting_ack = false;
                let mut disconnect_reason = "Discord gateway closed.".to_string();
                let mut fatal_error: Option<String> = None;

                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => {
                            let _ = write.close().await;
                            return;
                        }
                        _ = hb_interval.tick(), if hb_started => {
                            if awaiting_ack {
                                disconnect_reason = "Heartbeat ACK was not received from the Discord gateway.".to_string();
                                break;
                            }
                            awaiting_ack = true;
                            let hb = json!({"op": 1, "d": last_seq});
                            if write.send(Message::Text(hb.to_string().into())).await.is_err() {
                                disconnect_reason = "Heartbeat send failed.".to_string();
                                break;
                            }
                        }
                        msg = read.next() => {
                            let Some(Ok(frame)) = msg else {
                                break;
                            };
                            let Message::Text(txt) = frame else {
                                if let Message::Close(Some(cf)) = frame {
                                    let code: u16 = cf.code.into();
                                    if let Some(err_msg) = classify_gateway_close(code) {
                                        fatal_error = Some(err_msg.to_string());
                                    } else {
                                        disconnect_reason = format!("Discord gateway closed (code {code}).");
                                    }
                                    break;
                                }
                                if matches!(frame, Message::Close(None)) {
                                    break;
                                }
                                continue;
                            };
                            let Ok(payload) = serde_json::from_str::<DiscordGatewayPayload>(&txt) else {
                                continue;
                            };
                            if let Some(s) = payload.s {
                                last_seq = Some(s);
                            }
                            match payload.op {
                                10 => {
                                    heartbeat_ms = payload
                                        .d
                                        .as_ref()
                                        .and_then(|d| d.get("heartbeat_interval"))
                                        .and_then(|v| v.as_u64())
                                        .unwrap_or(41_250)
                                        .max(1);
                                    hb_interval = tokio::time::interval(Duration::from_millis(heartbeat_ms));
                                    hb_interval.tick().await;
                                    hb_started = true;
                                    awaiting_ack = false;
                                    let auth_msg = if let (Some(sid), Some(seq)) = (&session_id, last_seq) {
                                        json!({
                                            "op": 6,
                                            "d": { "token": token, "session_id": sid, "seq": seq }
                                        })
                                    } else {
                                        json!({
                                            "op": 2,
                                            "d": {
                                                "token": token,
                                                "intents": DISCORD_INTENTS,
                                                "properties": {
                                                    "os": std::env::consts::OS,
                                                    "browser": "moss-agent",
                                                    "device": "moss-agent"
                                                }
                                            }
                                        })
                                    };
                                    let _ = write.send(Message::Text(auth_msg.to_string().into())).await;
                                }
                                11 => {
                                    awaiting_ack = false;
                                }
                                1 => {
                                    let hb = json!({"op": 1, "d": last_seq});
                                    let _ = write.send(Message::Text(hb.to_string().into())).await;
                                }
                                7 => {
                                    disconnect_reason = "Discord gateway requested a reconnect.".to_string();
                                    break;
                                }
                                9 => {
                                    let resumable = payload.d.and_then(|v| v.as_bool()).unwrap_or(false);
                                    if !resumable {
                                        session_id = None;
                                        last_seq = None;
                                        resume_base = None;
                                    }
                                    disconnect_reason = "Discord gateway invalidated session.".to_string();
                                    break;
                                }
                                0 => {
                                    match payload.t.as_deref() {
                                        Some("READY") => {
                                            if let Some(d) = payload.d {
                                                if let Some(sid) = d.get("session_id").and_then(|v| v.as_str()) {
                                                    session_id = Some(sid.to_string());
                                                }
                                                if let Some(rurl) = d.get("resume_gateway_url").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                                                    resume_base = Some(rurl.to_string());
                                                }
                                            }
                                            attempts = 0;
                                            *status_ref.lock().await = ChannelAdapterStatus {
                                                state: "connected".to_string(),
                                                attempts: Some(0),
                                                last_error: None,
                                            };
                                        }
                                        Some("RESUMED") => {
                                            attempts = 0;
                                            *status_ref.lock().await = ChannelAdapterStatus {
                                                state: "connected".to_string(),
                                                attempts: Some(0),
                                                last_error: None,
                                            };
                                        }
                                        Some("MESSAGE_CREATE") => {
                                            if let Some(d) = payload.d {
                                                if let Ok(msg_data) = serde_json::from_value::<DiscordMessageCreate>(d) {
                                                    if msg_data.author.as_ref().and_then(|a| a.bot) == Some(true) {
                                                        continue;
                                                    }
                                                    let Some(cid) = msg_data.channel_id else { continue };
                                                    let Some(sid) = msg_data.author.as_ref().and_then(|a| a.id.clone()) else { continue };
                                                    let content = msg_data.content.as_deref().map(str::trim).unwrap_or("").to_string();
                                                    if content.is_empty() {
                                                        continue;
                                                    }
                                                    let sender_name = msg_data.author.and_then(|a| a.username);
                                                    let msg_id = msg_data.id;
                                                    let bindings: Vec<ChannelBinding> = bindings_ref
                                                        .lock()
                                                        .await
                                                        .iter()
                                                        .filter(|b| b.channel_type == "discord")
                                                        .cloned()
                                                        .collect();
                                                    let handler = handler_ref.lock().await.clone();
                                                    let tok_clone = token.clone();
                                                    let cli_clone = client.clone();
                                                    tokio::spawn(async move {
                                                        let Some(h) = handler else { return };
                                                        for binding in bindings {
                                                            if !is_sender_allowed(&binding, &sid, Some(&cid)) {
                                                                continue;
                                                            }
                                                            let res = h(binding, ChannelInboundMessage {
                                                                channel_id: cid.clone(),
                                                                sender_id: sid.clone(),
                                                                sender_name: sender_name.clone(),
                                                                text: content.clone(),
                                                                message_id: msg_id.clone(),
                                                            }).await;
                                                            if !res.handled {
                                                                continue;
                                                            }
                                                            let reply = if res.waiting_for_approval {
                                                                Some("Action paused for approval: open Moss Agent on your computer to review and approve it.".to_string())
                                                            } else {
                                                                res.reply_text
                                                            };
                                                            if let Some(txt) = reply.filter(|s| !s.trim().is_empty()) {
                                                                send_discord_reply(&cli_clone, &tok_clone, &cid, msg_id.as_deref(), &txt).await;
                                                            }
                                                            break;
                                                        }
                                                    });
                                                }
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }

                if let Some(err_msg) = fatal_error {
                    *cancel_slot.lock().await = None;
                    *status_ref.lock().await = ChannelAdapterStatus {
                        state: "error".to_string(),
                        attempts: None,
                        last_error: Some(err_msg),
                    };
                    return;
                }

                attempts += 1;
                let delay = 1000u64.saturating_mul(2u64.saturating_pow((attempts - 1).min(5))).min(30_000);
                *status_ref.lock().await = ChannelAdapterStatus {
                    state: "reconnecting".to_string(),
                    attempts: Some(attempts),
                    last_error: Some(disconnect_reason),
                };
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
                }
            }
            *status_ref.lock().await = ChannelAdapterStatus {
                state: "stopped".to_string(),
                attempts: None,
                last_error: None,
            };
        });

        Ok(())
    }

    pub async fn stop(&self) {
        if let Some(cancel) = self.cancel.lock().await.take() {
            cancel.cancel();
        }
        *self.status.lock().await = ChannelAdapterStatus {
            state: "stopped".to_string(),
            attempts: None,
            last_error: None,
        };
    }
}

fn retry_after_duration(body: Option<&str>) -> Duration {
    let secs = body
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| v.get("retry_after").and_then(|r| r.as_f64()))
        .filter(|f| f.is_finite() && *f > 0.0)
        .unwrap_or(1.0)
        .min(DISCORD_MAX_RETRY_AFTER_SECS);
    Duration::from_secs_f64(secs)
}

async fn send_discord_reply(
    client: &reqwest::Client,
    token: &str,
    channel_id: &str,
    reply_to: Option<&str>,
    text: &str,
) {
    let chunks = chunk_discord_message(text);
    for (i, chunk) in chunks.into_iter().enumerate() {
        let mut body = json!({
            "content": chunk,
            "allowed_mentions": { "parse": [] }
        });
        if i == 0 {
            if let Some(mid) = reply_to {
                body["message_reference"] = json!({
                    "message_id": mid,
                    "fail_if_not_exists": false
                });
            }
        }
        let url = format!("{DISCORD_API_BASE}/channels/{channel_id}/messages");
        if let Ok(resp) = client
            .post(&url)
            .header("authorization", format!("Bot {token}"))
            .json(&body)
            .send()
            .await
        {
            if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
                let delay = retry_after_duration(resp.text().await.ok().as_deref());
                tokio::time::sleep(delay).await;
                let _ = client
                    .post(&url)
                    .header("authorization", format!("Bot {token}"))
                    .json(&body)
                    .send()
                    .await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_preserve_code_fences() {
        let body = format!("```rust\n{}\n```", "let x = 1;\n".repeat(300));
        let chunks = chunk_discord_message(&body);
        assert!(chunks.len() >= 2);
        for c in &chunks {
            assert!(c.chars().count() <= DISCORD_MAX_CHARS);
            assert!(c.starts_with("```rust"));
            assert!(c.ends_with("```"));
        }
    }

    #[test]
    fn classifies_fatal_gateway_close_codes() {
        assert!(classify_gateway_close(4004).unwrap().contains("token"));
        assert!(classify_gateway_close(4014).unwrap().contains("Message Content Intent"));
        for code in [4010, 4011, 4012, 4013] {
            assert!(classify_gateway_close(code).is_some(), "expected {code} to be fatal");
        }
        for code in [1000, 1001, 4000, 4007, 4009] {
            assert!(classify_gateway_close(code).is_none(), "expected {code} to be reconnectable");
        }
    }

    #[test]
    fn parses_retry_after_and_clamps() {
        assert_eq!(
            retry_after_duration(Some(r#"{"retry_after": 2.5}"#)),
            Duration::from_secs_f64(2.5)
        );
        assert_eq!(
            retry_after_duration(Some(r#"{"retry_after": 999}"#)),
            Duration::from_secs_f64(DISCORD_MAX_RETRY_AFTER_SECS)
        );
        assert_eq!(retry_after_duration(None), Duration::from_secs(1));
    }
}
