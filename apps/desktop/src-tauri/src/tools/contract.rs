use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::protocol::PermissionPreset;
use crate::store::memory::MemoryStore;

#[derive(Debug, Clone)]
pub struct ToolOutcome {
    pub ok: bool,
    pub result: Value,
}

impl ToolOutcome {
    pub fn ok(msg: impl Into<String>) -> Self {
        Self {
            ok: true,
            result: Value::String(msg.into()),
        }
    }

    pub fn failed(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            result: Value::String(msg.into()),
        }
    }
}

pub struct ToolContext {
    pub workspace_root: String,
    pub cancel: CancellationToken,
    pub session_id: String,
    pub space_id: Option<String>,
    pub bot_id: Option<String>,
    pub memory: Option<Arc<MemoryStore>>,
    pub bot_memory: Option<Arc<MemoryStore>>,
    pub context_tokens: Option<u64>,
}

pub type BoxFut<T> = Pin<Box<dyn Future<Output = T> + Send>>;

pub type NeedsApprovalFn =
    Arc<dyn Fn(&HashMap<String, Value>, &ToolContext) -> BoxFut<bool> + Send + Sync>;

pub type ExecuteFn =
    Arc<dyn Fn(HashMap<String, Value>, Arc<ToolContext>) -> BoxFut<ToolOutcome> + Send + Sync>;

#[derive(Clone)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters_schema: Value,
    pub requires_workspace: bool,
    pub needs_approval: Option<NeedsApprovalFn>,
    pub execute: ExecuteFn,
}

pub enum PermissionDecision {
    Allow,
    Ask,
    Deny(String),
}

pub fn is_mutating_tool(tool: &ToolDefinition) -> bool {
    matches!(
        tool.name.as_str(),
        "write_file" | "edit_file" | "move_file" | "delete_file" | "run_command"
    ) || tool.needs_approval.is_some()
}

pub fn filter_tools_for_policy(
    tools: Vec<ToolDefinition>,
    preset: PermissionPreset,
) -> Vec<ToolDefinition> {
    if preset == PermissionPreset::ReadOnly {
        tools.into_iter().filter(|t| !is_mutating_tool(t)).collect()
    } else {
        tools
    }
}

pub fn evaluate_policy(
    preset: PermissionPreset,
    tool: &ToolDefinition,
    default_needs_approval: bool,
) -> PermissionDecision {
    if preset == PermissionPreset::ReadOnly && is_mutating_tool(tool) {
        return PermissionDecision::Deny(format!(
            "\"{}\" is disabled under the Read-only permission preset.",
            tool.name
        ));
    }
    if preset == PermissionPreset::WorkspaceAuto {
        if matches!(
            tool.name.as_str(),
            "write_file" | "edit_file" | "move_file"
        ) {
            return PermissionDecision::Allow;
        }
        return if default_needs_approval {
            PermissionDecision::Ask
        } else {
            PermissionDecision::Allow
        };
    }
    if default_needs_approval {
        PermissionDecision::Ask
    } else {
        PermissionDecision::Allow
    }
}
