use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;
use tokio::fs::File;
use tokio::io::AsyncReadExt;

use crate::protocol::GatePreview;
use crate::tools::core_tools::{format_skill_document, slugify_skill_name};
use crate::tools::paths::resolve_inside_workspace;

const MAX_PREVIEW_LINES: usize = 8;
const MAX_PREVIEW_CHARS: usize = 600;
const MAX_READ_BYTES: usize = 4096;

pub struct GateDescription {
    pub hint: String,
    pub preview: Option<GatePreview>,
}

fn as_text<'a>(args: &'a HashMap<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key).and_then(|v| v.as_str())
}

fn excerpt(body: &str) -> Option<String> {
    let lines: Vec<&str> = body.split('\n').collect();
    let for_lines = lines.len() > MAX_PREVIEW_LINES;
    let joined = lines
        .into_iter()
        .take(MAX_PREVIEW_LINES)
        .collect::<Vec<_>>()
        .join("\n");
    let for_chars = joined.chars().count() > MAX_PREVIEW_CHARS;
    let kept: String = if for_chars {
        joined.chars().take(MAX_PREVIEW_CHARS).collect()
    } else {
        joined
    };
    let shown = kept.trim_end();
    if shown.is_empty() {
        return None;
    }
    if for_lines || for_chars {
        Some(format!("{shown}…"))
    } else {
        Some(shown.to_string())
    }
}

fn human_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} bytes");
    }
    let kb = bytes as f64 / 1024.0;
    if kb < 100.0 {
        format!("{kb:.1} KB")
    } else {
        format!("{} KB", kb.round() as u64)
    }
}

fn preview_of(
    before: Option<String>,
    after: Option<String>,
    note: Option<String>,
    before_label: Option<&str>,
    after_label: Option<&str>,
) -> Option<GatePreview> {
    if before.is_none() && after.is_none() && note.is_none() {
        return None;
    }
    Some(GatePreview {
        before_label: before.as_ref().map(|_| before_label.unwrap_or("now").to_string()),
        before,
        after_label: after.as_ref().map(|_| after_label.unwrap_or("after").to_string()),
        after,
        note,
    })
}

struct ExistingFile {
    text: Option<String>,
    bytes: u64,
}

async fn existing_file(workspace_root: Option<&str>, candidate: Option<&str>) -> Option<ExistingFile> {
    let root = workspace_root?;
    let path_str = candidate?;
    let abs = resolve_inside_workspace(Path::new(root), path_str).await.ok()?;
    let meta = tokio::fs::metadata(&abs).await.ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut file = File::open(&abs).await.ok()?;
    let to_read = (meta.len() as usize).min(MAX_READ_BYTES);
    let mut buf = vec![0u8; to_read];
    let n = file.read(&mut buf).await.ok()?;
    buf.truncate(n);
    if buf.contains(&0) {
        return Some(ExistingFile {
            text: None,
            bytes: meta.len(),
        });
    }
    let text = excerpt(&String::from_utf8_lossy(&buf));
    Some(ExistingFile {
        text,
        bytes: meta.len(),
    })
}

fn count_edit_lines(text: Option<&str>) -> usize {
    let Some(t) = text else { return 0 };
    if t.is_empty() {
        return 0;
    }
    let breaks = t.split('\n').count();
    if t.ends_with('\n') {
        breaks - 1
    } else {
        breaks
    }
}

pub async fn describe_gate(
    tool_name: &str,
    args: &HashMap<String, Value>,
    workspace_root: Option<&str>,
) -> GateDescription {
    let path = as_text(args, "path").unwrap_or("that file");

    match tool_name {
        "delete_file" => {
            let now = existing_file(workspace_root, as_text(args, "path")).await;
            GateDescription {
                hint: format!("This deletes {path} for good. There is no bin to get it back from."),
                preview: preview_of(
                    now.as_ref().and_then(|n| n.text.clone()),
                    None,
                    now.as_ref().map(|n| human_bytes(n.bytes)),
                    Some("you have now"),
                    None,
                ),
            }
        }
        "write_file" => {
            let now = existing_file(workspace_root, as_text(args, "path")).await;
            let replacement = as_text(args, "content").unwrap_or("");
            let rep_len = replacement.chars().count() as u64;
            GateDescription {
                hint: if now.is_none() {
                    format!("This creates {path}.")
                } else {
                    format!("This replaces everything in {path}. What is in it now will be gone.")
                },
                preview: preview_of(
                    now.as_ref().and_then(|n| n.text.clone()),
                    excerpt(replacement),
                    Some(match &now {
                        None => human_bytes(rep_len),
                        Some(n) => format!("{} becoming {}", human_bytes(n.bytes), human_bytes(rep_len)),
                    }),
                    None,
                    Some(if now.is_none() { "the new file" } else { "after" }),
                ),
            }
        }
        "edit_file" => {
            let find = as_text(args, "find");
            let replace = as_text(args, "replace");
            let fl = count_edit_lines(find);
            let rl = count_edit_lines(replace);
            let noun = if fl == 1 { "line" } else { "lines" };
            GateDescription {
                hint: format!("This changes part of {path}. The rest of the file is left alone."),
                preview: preview_of(
                    find.and_then(excerpt),
                    replace.and_then(excerpt),
                    Some(format!("{fl} {noun} becoming {rl}")),
                    None,
                    None,
                ),
            }
        }
        "move_file" => {
            let to = as_text(args, "to").unwrap_or("somewhere else");
            let now = existing_file(workspace_root, as_text(args, "to")).await;
            let lbl = format!("what is in {to} now");
            GateDescription {
                hint: if now.is_none() {
                    format!("This moves {path} to {to}.")
                } else {
                    format!("This moves {path} to {to}, replacing what is there.")
                },
                preview: preview_of(
                    now.as_ref().and_then(|n| n.text.clone()),
                    None,
                    now.as_ref().map(|n| human_bytes(n.bytes)),
                    Some(&lbl),
                    None,
                ),
            }
        }
        "propose_bot" => {
            let name = as_text(args, "name").unwrap_or("New bot");
            let role = as_text(args, "role").unwrap_or("");
            let preset = as_text(args, "permissionPreset").unwrap_or("ask-writes");
            let instructions = as_text(args, "instructions");
            let role_part = if role.is_empty() {
                String::new()
            } else {
                format!(" ({role})")
            };
            GateDescription {
                hint: format!("This creates a new specialist bot \"{name}\"{role_part} with {preset} permissions."),
                preview: preview_of(
                    None,
                    instructions.and_then(excerpt),
                    Some(format!("Permissions: {preset}")),
                    None,
                    Some("instructions"),
                ),
            }
        }
        "propose_room" => {
            let name = as_text(args, "name").unwrap_or("Team Room");
            let members = args
                .get("memberBotIds")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "(none listed)".to_string());
            GateDescription {
                hint: format!("This creates a Team Room \"{name}\" with bots: {members}."),
                preview: None,
            }
        }
        "propose_skill" => {
            let raw_name = as_text(args, "name").unwrap_or("skill");
            let slug = {
                let s = slugify_skill_name(raw_name);
                if s.is_empty() { "skill".to_string() } else { s }
            };
            let description = as_text(args, "description").unwrap_or("");
            let body = as_text(args, "body").unwrap_or("");
            let doc = format_skill_document(&slug, description, body);
            let rel = format!(".agents/skills/{slug}/SKILL.md");
            GateDescription {
                hint: format!("This saves a reusable Space skill at {rel}."),
                preview: preview_of(
                    None,
                    excerpt(&doc),
                    Some(human_bytes(doc.len() as u64)),
                    None,
                    Some(&rel),
                ),
            }
        }
        "run_command" => {
            let command = as_text(args, "command").unwrap_or("");
            let timeout = args
                .get("timeoutSeconds")
                .and_then(|v| v.as_f64())
                .filter(|f| f.is_finite())
                .map(|f| format!("{}s timeout", f.round() as u64))
                .unwrap_or_else(|| "30s timeout".to_string());
            let note = match workspace_root {
                Some(r) if !r.is_empty() => format!("{r} · {timeout}"),
                _ => timeout,
            };
            GateDescription {
                hint: "This runs a shell command with your account's access to the machine, starting in the active Space folder. It is not confined to the Space.".to_string(),
                preview: preview_of(None, excerpt(command), Some(note), None, Some("command")),
            }
        }
        _ if tool_name.starts_with("mcp_") => GateDescription {
            hint: format!("This calls external MCP tool \"{tool_name}\"."),
            preview: preview_of(
                None,
                serde_json::to_string_pretty(args).ok().and_then(|s| excerpt(&s)),
                None,
                None,
                Some("arguments"),
            ),
        },
        _ => GateDescription {
            hint: format!("{tool_name} would change something in the Space."),
            preview: None,
        },
    }
}
