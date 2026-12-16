use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, Mutex};

use crate::plugins::shell::sanitize_shell_env;
use crate::store::secrets::SecretVault;
use crate::tools::contract::{ToolDefinition, ToolOutcome};
use crate::tools::limits::read_limit_bytes;

pub const MCP_PLUGIN_NAME: &str = "plugin-mcp";
const REQUEST_TIMEOUT_MS: u64 = 15_000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub url: Option<String>,
    pub auth_ref: Option<String>,
    pub read_only: Option<bool>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpToolDescriptor {
    name: String,
    description: Option<String>,
    input_schema: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
struct ToolsListResp {
    tools: Option<Vec<McpToolDescriptor>>,
}

#[derive(Debug, Deserialize)]
struct JsonRpcResp {
    id: Option<i64>,
    result: Option<Value>,
    error: Option<JsonRpcErr>,
}

#[derive(Debug, Deserialize)]
struct JsonRpcErr {
    code: Option<i64>,
    message: Option<String>,
}

pub enum McpClient {
    Stdio(Arc<StdioMcp>),
    Http(Arc<HttpMcp>),
}

impl McpClient {
    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        match self {
            Self::Stdio(s) => s.request(method, params).await,
            Self::Http(h) => h.request(method, params).await,
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) {
        match self {
            Self::Stdio(s) => s.notify(method, params).await,
            Self::Http(h) => {
                let _ = h.request(method, params).await;
            }
        }
    }

    pub async fn close(&self) {
        if let Self::Stdio(s) = self {
            s.close().await;
        }
    }
}

pub struct StdioMcp {
    server_id: String,
    next_id: AtomicI64,
    stdin: Mutex<tokio::process::ChildStdin>,
    pending: Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>>,
    child: Mutex<Option<Child>>,
}

impl StdioMcp {
    pub fn spawn(server: &McpServerConfig) -> Result<Arc<Self>, String> {
        let command = server
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("MCP stdio server \"{}\" is missing a command.", server.id))?;
        let mut cmd = Command::new(command);
        if let Some(ref args) = server.args {
            cmd.args(args);
        }
        cmd.env_clear()
            .envs(sanitize_shell_env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "MCP child missing stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "MCP child missing stdout".to_string())?;

        let pending: Arc<Mutex<HashMap<i64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let server_id = server.id.clone();

        tokio::spawn({
            let pending = pending.clone();
            let sid = server_id.clone();
            async move {
                let mut reader = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(msg) = serde_json::from_str::<JsonRpcResp>(trimmed) {
                        if let Some(id) = msg.id {
                            if let Some(tx) = pending.lock().await.remove(&id) {
                                if let Some(err) = msg.error {
                                    let _ = tx.send(Err(err.message.unwrap_or_else(|| {
                                        format!("JSON-RPC error {:?}", err.code)
                                    })));
                                } else {
                                    let _ = tx.send(Ok(msg.result.unwrap_or(Value::Null)));
                                }
                            }
                        }
                    }
                }
                let mut map = pending.lock().await;
                for (_, tx) in map.drain() {
                    let _ = tx.send(Err(format!("MCP server \"{sid}\" exited.")));
                }
            }
        });

        Ok(Arc::new(Self {
            server_id,
            next_id: AtomicI64::new(1),
            stdin: Mutex::new(stdin),
            pending,
            child: Mutex::new(Some(child)),
        }))
    }

    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let mut payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        let line = format!("{}\n", payload);
        {
            let mut stdin = self.stdin.lock().await;
            if let Err(e) = stdin.write_all(line.as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(e.to_string());
            }
            let _ = stdin.flush().await;
        }

        match tokio::time::timeout(Duration::from_millis(REQUEST_TIMEOUT_MS), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(format!("MCP server \"{}\" closed.", self.server_id)),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("MCP request \"{method}\" timed out."))
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Option<Value>) {
        let mut payload = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        let line = format!("{}\n", payload);
        let mut stdin = self.stdin.lock().await;
        let _ = stdin.write_all(line.as_bytes()).await;
        let _ = stdin.flush().await;
    }

    pub async fn close(&self) {
        let mut map = self.pending.lock().await;
        for (_, tx) in map.drain() {
            let _ = tx.send(Err(format!("MCP server \"{}\" closed.", self.server_id)));
        }
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.kill().await;
        }
    }
}

pub struct HttpMcp {
    endpoint: String,
    bearer: Option<String>,
    next_id: AtomicI64,
    session_header: Mutex<Option<String>>,
    client: reqwest::Client,
}

impl HttpMcp {
    pub fn new(server: &McpServerConfig, bearer: Option<String>) -> Result<Arc<Self>, String> {
        let endpoint = server
            .url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("MCP http server \"{}\" is missing a url.", server.id))?
            .to_string();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(REQUEST_TIMEOUT_MS))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Arc::new(Self {
            endpoint,
            bearer,
            next_id: AtomicI64::new(1),
            session_header: Mutex::new(None),
            client,
        }))
    }

    pub async fn request(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        let mut req = self
            .client
            .post(&self.endpoint)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .json(&payload);
        if let Some(ref b) = self.bearer {
            if !b.is_empty() {
                req = req.bearer_auth(b);
            }
        }
        if let Some(ref sid) = *self.session_header.lock().await {
            req = req.header("mcp-session-id", sid);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if let Some(sid) = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            if !sid.is_empty() {
                *self.session_header.lock().await = Some(sid.to_string());
            }
        }
        if !resp.status().is_success() {
            return Err(format!("MCP HTTP {} from {}", resp.status().as_u16(), self.endpoint));
        }
        let text = resp.text().await.map_err(|e| e.to_string())?;
        let json_text = if text.starts_with("data:") {
            text.lines()
                .find(|l| l.starts_with("data:"))
                .and_then(|l| l.strip_prefix("data:"))
                .map(str::trim)
                .unwrap_or("{}")
        } else {
            &text
        };
        let parsed: JsonRpcResp = serde_json::from_str(json_text).map_err(|e| e.to_string())?;
        if let Some(err) = parsed.error {
            return Err(err
                .message
                .unwrap_or_else(|| format!("MCP JSON-RPC error {:?}", err.code)));
        }
        Ok(parsed.result.unwrap_or(Value::Null))
    }
}

fn safe_id(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_us = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            if ch == '_' {
                if !prev_us {
                    out.push('_');
                }
                prev_us = true;
            } else {
                out.push(ch);
                prev_us = false;
            }
        } else if !prev_us {
            out.push('_');
            prev_us = true;
        }
    }
    out
}

fn format_mcp_result(res: &Value) -> (bool, String) {
    let Some(obj) = res.as_object() else {
        return (true, res.to_string());
    };
    let is_error = obj.get("isError").and_then(|v| v.as_bool()) == Some(true);
    let text = if let Some(arr) = obj.get("content").and_then(|v| v.as_array()) {
        let parts: Vec<String> = arr
            .iter()
            .map(|c| {
                c.get("text")
                    .and_then(|t| t.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| c.to_string())
            })
            .filter(|s| !s.is_empty())
            .collect();
        parts.join("\n").trim().to_string()
    } else {
        res.to_string()
    };
    let out = if text.is_empty() {
        "(no output)".to_string()
    } else {
        text
    };
    (!is_error, out)
}

#[derive(Serialize)]
pub struct McpMounted {
    #[serde(skip)]
    pub clients: Vec<Arc<McpClient>>,
    #[serde(skip)]
    pub tools: Vec<ToolDefinition>,
}

pub async fn mount_mcp_servers(
    servers: &[McpServerConfig],
    secrets: &SecretVault,
) -> McpMounted {
    let mut clients = Vec::new();
    let mut tools = Vec::new();

    for server in servers.iter().filter(|s| s.enabled != Some(false)) {
        let client = if server.transport == "stdio" {
            match StdioMcp::spawn(server) {
                Ok(c) => Arc::new(McpClient::Stdio(c)),
                Err(_) => continue,
            }
        } else {
            let bearer = server
                .auth_ref
                .as_deref()
                .and_then(|r| secrets.resolve(Some(r)));
            match HttpMcp::new(server, bearer) {
                Ok(c) => Arc::new(McpClient::Http(c)),
                Err(_) => continue,
            }
        };

        if client
            .request(
                "initialize",
                Some(json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "moss-agent", "version": "1.0.0" }
                })),
            )
            .await
            .is_err()
        {
            client.close().await;
            continue;
        }
        client.notify("notifications/initialized", None).await;

        let Ok(list_val) = client.request("tools/list", None).await else {
            client.close().await;
            continue;
        };
        let list_resp: ToolsListResp = serde_json::from_value(list_val).unwrap_or(ToolsListResp { tools: None });
        let discovered = list_resp.tools.unwrap_or_default();
        clients.push(client.clone());

        let read_only = server.read_only == Some(true);
        for remote in discovered {
            if remote.name.is_empty() {
                continue;
            }
            let tool_name = format!("mcp_{}_{}", safe_id(&server.id), safe_id(&remote.name));
            let desc = format!(
                "[MCP {}] {}",
                server.id,
                remote.description.as_deref().unwrap_or(&remote.name)
            );
            let schema = remote
                .input_schema
                .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
            let remote_name = remote.name.clone();
            let c_ref = client.clone();
            let tn_clone = tool_name.clone();

            tools.push(ToolDefinition {
                name: tool_name,
                description: desc,
                parameters_schema: schema,
                requires_workspace: false,
                needs_approval: if read_only {
                    None
                } else {
                    Some(Arc::new(|_, _| Box::pin(async { true })))
                },
                execute: Arc::new(move |args, ctx| {
                    let c = c_ref.clone();
                    let rn = remote_name.clone();
                    let tn = tn_clone.clone();
                    Box::pin(async move {
                        match c
                            .request("tools/call", Some(json!({ "name": rn, "arguments": args })))
                            .await
                        {
                            Ok(raw) => {
                                let (is_ok, text) = format_mcp_result(&raw);
                                let cap = read_limit_bytes(ctx.context_tokens).clamp(2048, 32_768);
                                let out = if text.chars().count() > cap {
                                    let head: String = text.chars().take(cap).collect();
                                    format!("{head}\n[truncated {} characters]", text.chars().count() - cap)
                                } else {
                                    text
                                };
                                if is_ok {
                                    ToolOutcome::ok(out)
                                } else {
                                    ToolOutcome::failed(out)
                                }
                            }
                            Err(e) => ToolOutcome::failed(format!("MCP call \"{tn}\" failed: {e}")),
                        }
                    })
                }),
            });
        }
    }

    McpMounted { clients, tools }
}
