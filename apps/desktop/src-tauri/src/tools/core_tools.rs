use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use regex::Regex;
use serde_json::{json, Value};
use tokio::fs;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

use crate::engine::clock::describe_local_time;
use crate::store::memory::NOTES_SECTION;
use crate::tools::contract::{ToolDefinition, ToolOutcome};
use crate::tools::limits::read_limit_bytes;
use crate::tools::paths::{atomic_write, resolve_inside_workspace};

const MAX_WRITE_CHARS: usize = 1024 * 1024;
const MAX_EDIT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LIST_ENTRIES: usize = 200;
const MAX_SEARCH_RESULTS: usize = 60;
const MAX_SEARCH_LINE: usize = 200;
const MAX_SEARCH_FILES: usize = 500;
const MAX_SEARCH_DEPTH: usize = 8;
const MAX_SEARCH_BYTES: u64 = 256 * 1024;

pub const ASK_USER_TOOL_NAME: &str = "ask_user";
pub const PROPOSE_SKILL_TOOL_NAME: &str = "propose_skill";

fn whole_number(value: Option<&Value>, fallback: usize) -> usize {
    match value {
        Some(Value::Number(n)) => n
            .as_f64()
            .filter(|f| f.is_finite() && *f >= 1.0)
            .map(|f| f.floor() as usize)
            .unwrap_or(fallback),
        Some(Value::String(s)) => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|f| f.is_finite() && *f >= 1.0)
            .map(|f| f.floor() as usize)
            .unwrap_or(fallback),
        _ => fallback,
    }
}

fn count_newlines(bytes: &[u8]) -> usize {
    bytes.iter().filter(|&&b| b == b'\n').count()
}

fn floor_utf8_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(e) => {
            // If truncated mid-sequence at the end of the slice, back up cleanly to char boundary.
            if e.error_len().is_none() {
                e.valid_up_to()
            } else {
                // Invalid interior bytes: avoid slicing through a trailing partial UTF-8 sequence.
                let mut len = bytes.len();
                let mut cont = 0usize;
                while len > 0 && cont < 3 && (bytes[len - 1] & 0xC0) == 0x80 {
                    len -= 1;
                    cont += 1;
                }
                if len > 0 && cont > 0 {
                    let lead = bytes[len - 1];
                    let expected = if (lead & 0xE0) == 0xC0 {
                        2
                    } else if (lead & 0xF0) == 0xE0 {
                        3
                    } else if (lead & 0xF8) == 0xF0 {
                        4
                    } else {
                        0
                    };
                    if expected > cont + 1 {
                        return len - 1;
                    }
                }
                bytes.len()
            }
        }
    }
}

fn shown_rel(workspace_root: &str, abs: &Path) -> String {
    if let Ok(rel) = abs.strip_prefix(workspace_root) {
        let s = rel.to_string_lossy().replace('\\', "/");
        return if s.is_empty() { ".".to_string() } else { s };
    }
    abs.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| ".".to_string())
}

fn shown_from_root(canonical_root: &Path, abs: &Path) -> String {
    if let Ok(rel) = abs.strip_prefix(canonical_root) {
        let s = rel.to_string_lossy().replace('\\', "/");
        return if s.is_empty() { ".".to_string() } else { s };
    }
    shown_rel(&canonical_root.to_string_lossy(), abs)
}

async fn file_exists_in_workspace(workspace_root: &str, candidate: &str) -> bool {
    if candidate.is_empty() || workspace_root.is_empty() {
        return false;
    }
    let Ok(target) = resolve_inside_workspace(Path::new(workspace_root), candidate).await else {
        return false;
    };
    fs::metadata(target)
        .await
        .map(|m| m.is_file())
        .unwrap_or(false)
}

pub fn slugify_skill_name(raw: &str) -> String {
    let lowered = raw.trim().to_lowercase();
    let replaced: String = lowered
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let collapsed = replaced
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    collapsed.chars().take(48).collect()
}

pub fn format_skill_document(slug: &str, description: &str, body: &str) -> String {
    let safe_desc = description.replace(['\r', '\n'], " ").trim().to_string();
    let safe_body = body.trim();
    format!("---\nname: {slug}\ndescription: {safe_desc}\n---\n\n{safe_body}\n")
}

pub fn current_time_tool() -> ToolDefinition {
    ToolDefinition {
        name: "current_time".to_string(),
        description: "Return the current local date and time, with the machine's UTC offset. The date is also in your instructions; call this only when the time of day matters.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        }),
        requires_workspace: false,
        needs_approval: None,
        execute: Arc::new(|_, _| Box::pin(async move { ToolOutcome::ok(describe_local_time()) })),
    }
}

pub fn list_dir_tool() -> ToolDefinition {
    ToolDefinition {
        name: "list_dir".to_string(),
        description: "List the entries in a folder inside the Space. Output is capped at 200 entries and says when the cap stopped it. Use \".\" for the top of the Space.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Folder to list, relative to the Space. Use \".\" for the root."
                }
            },
            "required": ["path"]
        }),
        requires_workspace: true,
        needs_approval: None,
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let candidate = args
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or(".");
                let target = match resolve_inside_workspace(Path::new(&ctx.workspace_root), candidate).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let Ok(meta) = fs::metadata(&target).await else {
                    return ToolOutcome::failed(format!("\"{candidate}\" is not a folder in this Space."));
                };
                if !meta.is_dir() {
                    return ToolOutcome::failed(format!("{candidate} is a file, not a folder."));
                }
                let Ok(mut rd) = fs::read_dir(&target).await else {
                    return ToolOutcome::failed(format!("\"{candidate}\" is not a folder in this Space."));
                };
                let mut entries: Vec<(bool, String)> = Vec::new();
                while let Ok(Some(entry)) = rd.next_entry().await {
                    let is_dir = entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
                    entries.push((is_dir, entry.file_name().to_string_lossy().to_string()));
                }
                entries.sort_by(|a, b| match (a.0, b.0) {
                    (true, false) => std::cmp::Ordering::Less,
                    (false, true) => std::cmp::Ordering::Greater,
                    _ => a.1.cmp(&b.1),
                });
                let total = entries.len();
                let shown: Vec<String> = entries
                    .iter()
                    .take(MAX_LIST_ENTRIES)
                    .map(|(is_dir, name)| format!("{} {name}", if *is_dir { "dir  " } else { "file " }))
                    .collect();
                let more = if total > shown.len() {
                    format!("\n[{} more entries not shown]", total - shown.len())
                } else {
                    String::new()
                };
                let noun = if total == 1 { "entry" } else { "entries" };
                ToolOutcome::ok(format!("{candidate}: {total} {noun}\n{}{more}", shown.join("\n")))
            })
        }),
    }
}

pub fn read_file_tool() -> ToolDefinition {
    ToolDefinition {
        name: "read_file".to_string(),
        description: "Read a UTF-8 text file inside the Space. One read returns only a fraction of the model window, so a large file arrives cut and the result says which line to carry on from: pass `from` to read on from there rather than reading the beginning again. `from` and `lines` are how you reach the part of a big file a search pointed at, and how you follow a result that was cut.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "File to read, relative to the Space."
                },
                "from": {
                    "type": "number",
                    "description": "Line to start at, counting from 1. Defaults to the first line. Pass the line a cut result or a search named to read on from there."
                },
                "lines": {
                    "type": "number",
                    "description": "Return at most this many lines. Defaults to as many as fit."
                }
            },
            "required": ["path"]
        }),
        requires_workspace: true,
        needs_approval: None,
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let candidate = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                if candidate.is_empty() {
                    return ToolOutcome::failed("read_file needs a path.");
                }
                let target = match resolve_inside_workspace(Path::new(&ctx.workspace_root), candidate).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let Ok(meta) = fs::metadata(&target).await else {
                    return ToolOutcome::failed(format!("There is no file \"{candidate}\" in this Space."));
                };
                if !meta.is_file() {
                    return ToolOutcome::failed(format!("{candidate} is a folder, not a file."));
                }
                let Ok(file) = fs::File::open(&target).await else {
                    return ToolOutcome::failed(format!("There is no file \"{candidate}\" in this Space."));
                };

                let limit = read_limit_bytes(ctx.context_tokens);
                let start_line = whole_number(args.get("from"), 1);
                let want_lines = whole_number(args.get("lines"), 0);
                let mut reader = BufReader::new(file);

                // Skip forward to `start_line` without loading the entire file into RAM.
                if start_line > 1 {
                    let mut line_no = 1usize;
                    let mut line_buf = Vec::new();
                    while line_no < start_line {
                        line_buf.clear();
                        let read = match reader.read_until(b'\n', &mut line_buf).await {
                            Ok(n) => n,
                            Err(e) => {
                                return ToolOutcome::failed(format!("Could not read \"{candidate}\": {e}"));
                            }
                        };
                        if read == 0 {
                            let total_lines = line_no.saturating_sub(1);
                            return ToolOutcome::ok(format!(
                                "\"{candidate}\" is {total_lines} lines long, so there is nothing at line {start_line}."
                            ));
                        }
                        line_no += 1;
                    }
                }

                let mut body = Vec::new();
                let mut cut_by_window = false;
                let mut cut_by_lines = false;
                let mut has_more = false;

                if want_lines > 0 {
                    let mut lines_read = 0usize;
                    let mut line_buf = Vec::new();
                    while lines_read < want_lines {
                        let remain = limit.saturating_sub(body.len());
                        if remain == 0 {
                            cut_by_window = true;
                            has_more = true;
                            break;
                        }
                        line_buf.clear();
                        let read = match (&mut reader)
                            .take((remain + 1) as u64)
                            .read_until(b'\n', &mut line_buf)
                            .await
                        {
                            Ok(n) => n,
                            Err(e) => {
                                return ToolOutcome::failed(format!("Could not read \"{candidate}\": {e}"));
                            }
                        };
                        if read == 0 {
                            break;
                        }
                        if read > remain {
                            body.extend_from_slice(&line_buf[..remain]);
                            cut_by_window = true;
                            has_more = true;
                            break;
                        }
                        body.extend_from_slice(&line_buf);
                        lines_read += 1;
                    }
                    if !cut_by_window && lines_read == want_lines {
                        let mut probe = [0u8; 1];
                        if matches!(reader.read(&mut probe).await, Ok(n) if n > 0) {
                            cut_by_lines = true;
                            has_more = true;
                        }
                    }
                } else {
                    let read = match (&mut reader).take((limit + 1) as u64).read_to_end(&mut body).await {
                        Ok(n) => n,
                        Err(e) => {
                            return ToolOutcome::failed(format!("Could not read \"{candidate}\": {e}"));
                        }
                    };
                    if read > limit {
                        body.truncate(limit);
                        cut_by_window = true;
                        has_more = true;
                    }
                }

                // Never slice through a multi-byte UTF-8 character when truncating.
                if cut_by_window {
                    let safe_len = floor_utf8_len(&body);
                    body.truncate(safe_len);
                }

                let text = String::from_utf8_lossy(&body).to_string();
                if !has_more {
                    return ToolOutcome::ok(text);
                }
                let carried = start_line + count_newlines(&body);
                let onward = if carried > start_line {
                    format!(
                        "Lines {start_line} to {} came back; call read_file again with from={carried} to carry on, or search_files to go straight to the part you need.",
                        carried - 1
                    )
                } else {
                    "That stretch is one unbroken line, longer than a single read, so there is no later line to continue from: use search_files to find the text you want rather than reading on.".to_string()
                };
                let window_str = ctx
                    .context_tokens
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| "unknown".to_string());
                if cut_by_window {
                    ToolOutcome::ok(format!(
                        "{text}\n\n[truncated: {} of {} bytes were read — this model's window is {window_str} tokens, so a larger read would not fit in the turn. {onward}]",
                        body.len(),
                        meta.len()
                    ))
                } else {
                    let _ = cut_by_lines;
                    ToolOutcome::ok(format!(
                        "{text}\n\n[stopped after {want_lines} lines. {onward}]"
                    ))
                }
            })
        }),
    }
}

async fn matching_lines(
    read: &Path,
    shown: &Path,
    needle: &str,
    canonical_root: &Path,
) -> (Vec<String>, Option<u64>) {
    let Ok(meta) = fs::metadata(read).await else {
        return (Vec::new(), None);
    };
    if meta.len() > MAX_SEARCH_BYTES {
        return (Vec::new(), Some(meta.len()));
    }
    let Ok(body) = fs::read(read).await else {
        return (Vec::new(), None);
    };
    let check_len = body.len().min(4096);
    if body[..check_len].contains(&0) {
        return (Vec::new(), None);
    }
    let path = shown_from_root(canonical_root, shown);
    let text = String::from_utf8_lossy(&body);
    let mut out = Vec::new();
    for (idx, line) in text.split('\n').enumerate() {
        if line.to_lowercase().contains(needle) {
            let shown_line = if line.chars().count() > MAX_SEARCH_LINE {
                let cut: String = line.chars().take(MAX_SEARCH_LINE).collect();
                format!("{cut}…")
            } else {
                line.to_string()
            };
            out.push(format!("{path}:{}: {shown_line}", idx + 1));
        }
    }
    (out, None)
}

pub fn search_files_tool() -> ToolDefinition {
    ToolDefinition {
        name: "search_files".to_string(),
        description: "Search the Space for a word or phrase, in file names and inside text files. Answers one result per line as `path:line: text` — the text is the file's own line, spaces included, so it can be pasted into edit_file, and the line number is where to read from. Capped at 60 results, and it says when the cap stopped it or a file was too big to search. Use this before listing folders one by one.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "The word or phrase to look for."
                },
                "path": {
                    "type": "string",
                    "description": "Where to look: a folder to search inside, or a single file. Defaults to the whole Space."
                }
            },
            "required": ["query"]
        }),
        requires_workspace: true,
        needs_approval: None,
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let query = args.get("query").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
                if query.is_empty() {
                    return ToolOutcome::failed("search_files needs something to look for.");
                }
                let base = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
                let target = match resolve_inside_workspace(Path::new(&ctx.workspace_root), base).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let canonical_root = fs::canonicalize(&ctx.workspace_root)
                    .await
                    .unwrap_or_else(|_| PathBuf::from(&ctx.workspace_root));
                let needle = query.to_lowercase();
                let Ok(aimed) = fs::metadata(&target).await else {
                    return ToolOutcome::failed(format!("There is no \"{base}\" in this Space."));
                };
                if aimed.is_file() {
                    let (lines, skipped) = matching_lines(&target, &target, &needle, &canonical_root).await;
                    if let Some(sz) = skipped {
                        return ToolOutcome::ok(format!(
                            "\"{base}\" is {sz} bytes, more than a search reads through ({MAX_SEARCH_BYTES}): read it with read_file and `from`, or search for a phrase nearer what you want."
                        ));
                    }
                    if lines.is_empty() {
                        return ToolOutcome::ok(format!("Nothing in \"{base}\" matches \"{query}\"."));
                    }
                    let shown_hits: Vec<String> = lines.iter().take(MAX_SEARCH_RESULTS).cloned().collect();
                    let more = if lines.len() > shown_hits.len() {
                        format!("\n[stopped at {MAX_SEARCH_RESULTS} results; narrow the search]")
                    } else {
                        String::new()
                    };
                    return ToolOutcome::ok(format!("{}{more}", shown_hits.join("\n")));
                }

                let mut hits = Vec::new();
                let mut skipped = Vec::new();
                let mut escaped = Vec::new();
                let mut visited = HashSet::new();
                if let Ok(canon_start) = fs::canonicalize(&target).await {
                    visited.insert(canon_start);
                }
                let mut queue = VecDeque::new();
                queue.push_back((target, 0usize));
                let mut scanned = 0usize;
                let mut ran_out = false;

                while let Some((dir_path, depth)) = queue.pop_front() {
                    if hits.len() >= MAX_SEARCH_RESULTS || ran_out {
                        break;
                    }
                    let Ok(mut rd) = fs::read_dir(&dir_path).await else {
                        continue;
                    };
                    while let Ok(Some(entry)) = rd.next_entry().await {
                        if hits.len() >= MAX_SEARCH_RESULTS {
                            break;
                        }
                        let name = entry.file_name().to_string_lossy().to_string();
                        if name == ".git" || name == "node_modules" {
                            continue;
                        }
                        let abs = entry.path();
                        let file_type = entry.file_type().await.ok();
                        let is_link = file_type.as_ref().map(|t| t.is_symlink()).unwrap_or(false);
                        /*
                         * `read_dir` reports the link rather than what it points at, so an
                         * unfollowed check here reads `/etc/passwd` through any link left in
                         * the Space and quotes its lines back as a hit. A link is therefore
                         * resolved the same way every other path is, and the ones that leave
                         * the Space are named in the result: a search that quietly skipped a
                         * file would be answering "nothing matches" about a file it never read.
                         */
                        let read_path = if is_link {
                            match resolve_inside_workspace(
                                Path::new(&ctx.workspace_root),
                                &abs.to_string_lossy(),
                            )
                            .await
                            {
                                Ok(resolved) => resolved,
                                Err(_) => {
                                    escaped.push(shown_from_root(&canonical_root, &abs));
                                    continue;
                                }
                            }
                        } else {
                            abs.clone()
                        };
                        let is_dir = if is_link {
                            fs::metadata(&read_path)
                                .await
                                .map(|m| m.is_dir())
                                .unwrap_or(false)
                        } else {
                            file_type.map(|t| t.is_dir()).unwrap_or(false)
                        };
                        if is_dir {
                            if depth < MAX_SEARCH_DEPTH {
                                let canon_dir = fs::canonicalize(&read_path)
                                    .await
                                    .unwrap_or_else(|_| read_path.clone());
                                if visited.insert(canon_dir) {
                                    queue.push_back((abs.clone(), depth + 1));
                                }
                            }
                            if name.to_lowercase().contains(&needle) {
                                hits.push(format!("{} (folder)", shown_from_root(&canonical_root, &abs)));
                            }
                            continue;
                        }
                        scanned += 1;
                        if scanned > MAX_SEARCH_FILES {
                            ran_out = true;
                            break;
                        }
                        if name.to_lowercase().contains(&needle) {
                            hits.push(shown_from_root(&canonical_root, &abs));
                        }
                        let (lines, skip) = matching_lines(&read_path, &abs, &needle, &canonical_root).await;
                        if let Some(sz) = skip {
                            skipped.push(format!("{} ({sz} bytes)", shown_from_root(&canonical_root, &abs)));
                        }
                        for line in lines {
                            if hits.len() >= MAX_SEARCH_RESULTS {
                                break;
                            }
                            hits.push(line);
                        }
                    }
                }

                let mut notes = Vec::new();
                if hits.len() >= MAX_SEARCH_RESULTS {
                    notes.push(format!("stopped at {MAX_SEARCH_RESULTS} results; narrow the search"));
                }
                if ran_out {
                    notes.push(format!("stopped after {MAX_SEARCH_FILES} files; search inside one folder instead"));
                }
                if !skipped.is_empty() {
                    notes.push(format!(
                        "too big to search through: {} — read those with read_file and `from`, or search for a phrase nearer what you want",
                        skipped.join(", ")
                    ));
                }
                if !escaped.is_empty() {
                    notes.push(format!(
                        "not searched, because they point outside this Space: {} — a link is followed only where it lands inside the folder you are working in",
                        escaped.join(", ")
                    ));
                }
                let capped: String = notes.into_iter().map(|n| format!("\n[{n}]")).collect();
                if hits.is_empty() {
                    ToolOutcome::ok(format!("Nothing in this Space matches \"{query}\".{capped}"))
                } else {
                    ToolOutcome::ok(format!("{}{capped}", hits.join("\n")))
                }
            })
        }),
    }
}

pub fn write_file_tool() -> ToolDefinition {
    ToolDefinition {
        name: "write_file".to_string(),
        description: "Create or replace a UTF-8 text file inside the Space. Send the complete new contents, not a fragment. Replacing a file that already exists asks the person first; creating one does not. This is not a rename: writing the text under a new name leaves the old file where it was.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "File to write, relative to the Space." },
                "content": { "type": "string", "description": "The complete new contents of the file." }
            },
            "required": ["path", "content"]
        }),
        requires_workspace: true,
        needs_approval: Some(Arc::new(|args, ctx| {
            let p = args.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let root = ctx.workspace_root.clone();
            Box::pin(async move { file_exists_in_workspace(&root, &p).await })
        })),
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let candidate = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
                if candidate.is_empty() {
                    return ToolOutcome::failed("write_file needs a path.");
                }
                if content.chars().count() > MAX_WRITE_CHARS {
                    return ToolOutcome::failed(format!(
                        "That is {} characters; write_file accepts at most {MAX_WRITE_CHARS}.",
                        content.chars().count()
                    ));
                }
                let target = match resolve_inside_workspace(Path::new(&ctx.workspace_root), candidate).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let existing = fs::metadata(&target).await.ok();
                if let Some(ref meta) = existing {
                    if meta.is_dir() {
                        return ToolOutcome::failed(format!("{candidate} is a folder, not a file."));
                    }
                    let full_read = read_limit_bytes(ctx.context_tokens) as u64;
                    if meta.len() > full_read {
                        return ToolOutcome::failed(format!(
                            "\"{candidate}\" is {} bytes, and a read returns at most {full_read} on this model's window — so the whole file was never sent. Writing it back would store only the part you saw and lose the rest. Call edit_file with the text you want to change instead.",
                            meta.len()
                        ));
                    }
                }
                if let Some(parent) = target.parent() {
                    if let Err(e) = fs::create_dir_all(parent).await {
                        return ToolOutcome::failed(format!("Could not write \"{candidate}\": {e}"));
                    }
                }
                if let Err(e) = atomic_write(&target, content.as_bytes()).await {
                    return ToolOutcome::failed(format!("Could not write \"{candidate}\": {e}"));
                }
                ToolOutcome::ok(format!(
                    "{} {candidate} ({} characters).",
                    if existing.is_none() { "Created" } else { "Replaced" },
                    content.chars().count()
                ))
            })
        }),
    }
}

fn line_around(body: &str, needle: &str) -> Option<String> {
    let at = body.find(needle)?;
    let start = body[..at].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let end = body[at..].find('\n').map(|i| at + i).unwrap_or(body.len());
    Some(body[start..end].to_string())
}

pub fn edit_file_tool() -> ToolDefinition {
    ToolDefinition {
        name: "edit_file".to_string(),
        description: "Replace one exact piece of text inside a file and leave the rest of it alone. Send the smallest snippet that is unique, plus what it becomes — not the whole file. Use this instead of write_file when the file is large, or when only part of it should change. It refuses when the snippet is absent or appears more than once, so read the file first if it is not clear which occurrence you mean.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "The file to change, relative to the Space." },
                "find": { "type": "string", "description": "The exact text to replace. Must appear exactly once in the file." },
                "replace": { "type": "string", "description": "What that text becomes. Empty deletes it." }
            },
            "required": ["path", "find", "replace"]
        }),
        requires_workspace: true,
        needs_approval: Some(Arc::new(|_, _| Box::pin(async { true }))),
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let candidate = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let find = args.get("find").and_then(|v| v.as_str()).unwrap_or("");
                let replace = args.get("replace").and_then(|v| v.as_str()).unwrap_or("");
                if candidate.is_empty() {
                    return ToolOutcome::failed("edit_file needs a path.");
                }
                if find.is_empty() {
                    return ToolOutcome::failed("edit_file needs the text to replace. To rewrite a whole small file, use write_file.");
                }
                if find == replace {
                    return ToolOutcome::failed("The replacement is the same text, so there is nothing to change.");
                }
                let target = match resolve_inside_workspace(Path::new(&ctx.workspace_root), candidate).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let Ok(meta) = fs::metadata(&target).await else {
                    return ToolOutcome::failed(format!("There is no file \"{candidate}\" in this Space."));
                };
                if !meta.is_file() {
                    return ToolOutcome::failed(format!("{candidate} is a folder, not a file."));
                }
                if meta.len() > MAX_EDIT_BYTES {
                    return ToolOutcome::failed(format!(
                        "{candidate} is {} bytes, which is more than this tool will read in one go ({MAX_EDIT_BYTES}).",
                        meta.len()
                    ));
                }
                let body = match fs::read_to_string(&target).await {
                    Ok(b) => b,
                    Err(e) => return ToolOutcome::failed(format!("Could not change \"{candidate}\": {e}")),
                };
                let occurrences = body.matches(find).count();
                if occurrences == 0 {
                    return ToolOutcome::failed(format!(
                        "That text is not in {candidate}. Read the file to see it as it is rather than as you remember it."
                    ));
                }
                if occurrences > 1 {
                    return ToolOutcome::failed(format!(
                        "That text appears {occurrences} times in {candidate}. Send a longer snippet that only matches the place you mean."
                    ));
                }
                let after = body.replacen(find, replace, 1);
                if let Err(e) = atomic_write(&target, after.as_bytes()).await {
                    return ToolOutcome::failed(format!("Could not change \"{candidate}\": {e}"));
                }
                let changed = if replace.is_empty() {
                    None
                } else {
                    line_around(&after, replace)
                };
                let note = match changed {
                    Some(l) => {
                        let cut: String = l.chars().take(MAX_SEARCH_LINE).collect();
                        format!(" The line now reads: \"{cut}\"")
                    }
                    None => String::new(),
                };
                let new_len = meta.len() as isize - find.len() as isize + replace.len() as isize;
                ToolOutcome::ok(format!(
                    "Changed 1 place in {candidate} ({} characters replaced, {new_len} bytes now).{note}",
                    find.chars().count()
                ))
            })
        }),
    }
}

pub fn move_file_tool() -> ToolDefinition {
    ToolDefinition {
        name: "move_file".to_string(),
        description: "Move or rename one file inside the Space. To rename notes.txt to garden.txt, call it with path \"notes.txt\" and to \"garden.txt\". The file keeps one copy and no text is rewritten. The destination folder is created when missing; replacing a file that is already there asks the person first. Folders are not moved.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "The file to move, relative to the Space." },
                "to": { "type": "string", "description": "The path it should have afterwards." }
            },
            "required": ["path", "to"]
        }),
        requires_workspace: true,
        needs_approval: Some(Arc::new(|args, ctx| {
            let to = args.get("to").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let root = ctx.workspace_root.clone();
            Box::pin(async move { file_exists_in_workspace(&root, &to).await })
        })),
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let from = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let to = args.get("to").and_then(|v| v.as_str()).unwrap_or("");
                if from.is_empty() || to.is_empty() {
                    return ToolOutcome::failed("move_file needs both a path and a destination.");
                }
                let src = match resolve_inside_workspace(Path::new(&ctx.workspace_root), from).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let dst = match resolve_inside_workspace(Path::new(&ctx.workspace_root), to).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let Ok(meta) = fs::metadata(&src).await else {
                    return ToolOutcome::failed(format!("There is no file \"{from}\" in this Space."));
                };
                if meta.is_dir() {
                    return ToolOutcome::failed("Only files are moved, not folders.");
                }
                if let Some(parent) = dst.parent() {
                    let _ = fs::create_dir_all(parent).await;
                }
                if let Err(e) = fs::rename(&src, &dst).await {
                    return ToolOutcome::failed(format!("Could not move \"{from}\": {e}"));
                }
                ToolOutcome::ok(format!("Moved {from} to {to}."))
            })
        }),
    }
}

pub fn delete_file_tool() -> ToolDefinition {
    ToolDefinition {
        name: "delete_file".to_string(),
        description: "Delete one file from the Space, for good. There is no bin to get it back from, so this asks the person every single time. Name the file you are deleting, and never use a shell command to do this instead.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "The file to delete, relative to the Space." }
            },
            "required": ["path"]
        }),
        requires_workspace: true,
        needs_approval: Some(Arc::new(|_, _| Box::pin(async { true }))),
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let candidate = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                if candidate.is_empty() {
                    return ToolOutcome::failed("delete_file needs a path.");
                }
                let target = match resolve_inside_workspace(Path::new(&ctx.workspace_root), candidate).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let Ok(meta) = fs::metadata(&target).await else {
                    return ToolOutcome::failed(format!("There is no file \"{candidate}\" in this Space."));
                };
                if meta.is_dir() {
                    return ToolOutcome::failed("delete_file removes one file, not a folder.");
                }
                match fs::remove_file(&target).await {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        return ToolOutcome::failed(format!("There is no file \"{candidate}\" in this Space."));
                    }
                    Err(e) => {
                        return ToolOutcome::failed(format!("Could not delete \"{candidate}\": {e}"));
                    }
                }
                ToolOutcome::ok(format!("Deleted {candidate}."))
            })
        }),
    }
}

pub fn update_memory_tool() -> ToolDefinition {
    ToolDefinition {
        name: "update_memory".to_string(),
        description: "Write something down to remember next time: a preference, a decision, how something is set up. Choose the section the fact belongs in, write one short sentence about the person or their work, and pass `replaces` with the old bullet when this corrects one that is already there.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "section": { "type": "string", "description": "\"About the user\" for the person, \"About their work\" for their projects, or \"Notes\" for anything else. Defaults to Notes." },
                "text": { "type": "string", "description": "The bullet to store, in the third person, as one short sentence." },
                "replaces": { "type": "string", "description": "Text of an existing bullet this one corrects." },
                "scope": { "type": "string", "enum": ["user", "bot"], "description": "\"user\" (default) for facts about the person shared across all bots; \"bot\" for this specialist bot’s own private working notes." }
            },
            "required": ["text"]
        }),
        requires_workspace: false,
        needs_approval: None,
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                let scope = args.get("scope").and_then(|v| v.as_str()).unwrap_or("user");
                let store = if scope == "bot" {
                    let Some(bm) = ctx.bot_memory.as_ref() else {
                        return ToolOutcome::failed(
                            "Bot memory is not available in this turn, so scope=\"bot\" cannot write to shared user memory.",
                        );
                    };
                    bm
                } else {
                    let Some(um) = ctx.memory.as_ref() else {
                        return ToolOutcome::failed("Memory is not available in this turn.");
                    };
                    um
                };
                let section = args
                    .get("section")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(NOTES_SECTION);
                let text = args
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if text.is_empty() {
                    return ToolOutcome::failed("update_memory needs something to remember.");
                }
                let replaces = args
                    .get("replaces")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if !replaces.is_empty() {
                    let pat = format!("(?iu){}", regex::escape(replaces));
                    if let Ok(re) = Regex::new(&pat) {
                        if let Err(e) = store.replace_in(section, &re, text).await {
                            return ToolOutcome::failed(e);
                        }
                        return ToolOutcome::ok(format!("Updated what is written under \"{section}\"."));
                    }
                }
                if let Err(e) = store.add(section, text).await {
                    return ToolOutcome::failed(e);
                }
                ToolOutcome::ok(format!("Remembered under \"{section}\"."))
            })
        }),
    }
}

pub fn ask_user_tool() -> ToolDefinition {
    ToolDefinition {
        name: ASK_USER_TOOL_NAME.to_string(),
        description: "Ask the person a short clarifying question when a decision cannot be inferred from the workspace or instructions. Optionally provide 2-4 concise choices. Calling this pauses the turn until the person answers.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "question": { "type": "string", "description": "The concise question to ask the person." },
                "options": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Optional short answer choices to show as buttons."
                },
                "allowFreeform": { "type": "boolean", "description": "Allow typing a custom reply (defaults to true)." }
            },
            "required": ["question"]
        }),
        requires_workspace: false,
        needs_approval: None,
        execute: Arc::new(|_, _| Box::pin(async { ToolOutcome::ok("Waiting for the person to answer.") })),
    }
}

pub fn propose_skill_tool() -> ToolDefinition {
    ToolDefinition {
        name: PROPOSE_SKILL_TOOL_NAME.to_string(),
        description: "Propose saving a reusable workflow or procedure into `.agents/skills/<name>/SKILL.md` inside the active Space. Always asks the user for approval with the exact file contents first.".to_string(),
        parameters_schema: json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Short skill name (normalized to kebab-case, e.g. \"release-checklist\")." },
                "description": { "type": "string", "description": "One-line description of when to use this skill." },
                "body": { "type": "string", "description": "Step-by-step Markdown instructions for the skill." }
            },
            "required": ["name", "description", "body"]
        }),
        requires_workspace: true,
        needs_approval: Some(Arc::new(|_, _| Box::pin(async { true }))),
        execute: Arc::new(|args, ctx| {
            Box::pin(async move {
                if ctx.workspace_root.is_empty() {
                    return ToolOutcome::failed("propose_skill requires an active Space folder.");
                }
                let slug = slugify_skill_name(args.get("name").and_then(|v| v.as_str()).unwrap_or(""));
                let description = args.get("description").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
                let body = args.get("body").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
                if slug.len() < 2 || description.is_empty() || body.is_empty() {
                    return ToolOutcome::failed("propose_skill requires name, description, and body.");
                }
                let rel = format!(".agents/skills/{slug}/SKILL.md");
                let abs = match resolve_inside_workspace(Path::new(&ctx.workspace_root), &rel).await {
                    Ok(p) => p,
                    Err(msg) => return ToolOutcome::failed(msg),
                };
                let doc = format_skill_document(&slug, description, body);
                if let Some(parent) = abs.parent() {
                    let _ = fs::create_dir_all(parent).await;
                }
                if let Err(e) = fs::write(&abs, doc).await {
                    return ToolOutcome::failed(format!("Could not save skill: {e}"));
                }
                ToolOutcome::ok(format!("Saved skill \"{slug}\" at {rel}."))
            })
        }),
    }
}

pub fn all_core_tools() -> Vec<ToolDefinition> {
    vec![
        current_time_tool(),
        read_file_tool(),
        list_dir_tool(),
        search_files_tool(),
        write_file_tool(),
        edit_file_tool(),
        move_file_tool(),
        delete_file_tool(),
        update_memory_tool(),
        ask_user_tool(),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tokio_util::sync::CancellationToken;

    use crate::tools::contract::ToolContext;

    fn temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn context(root: &Path) -> Arc<ToolContext> {
        Arc::new(ToolContext {
            workspace_root: root.to_string_lossy().to_string(),
            cancel: CancellationToken::new(),
            session_id: "session".to_string(),
            space_id: None,
            bot_id: None,
            memory: None,
            bot_memory: None,
            context_tokens: Some(32_768),
        })
    }

    async fn search(root: &Path, query: &str) -> String {
        let tool = search_files_tool();
        let mut args = HashMap::new();
        args.insert("query".to_string(), Value::String(query.to_string()));
        let outcome = (tool.execute)(args, context(root)).await;
        assert!(outcome.ok, "search failed: {:?}", outcome.result);
        outcome.result.as_str().unwrap_or("").to_string()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_that_leaves_the_space_is_named_rather_than_read() {
        let space = temp_dir("moss_search_link");
        let outside = temp_dir("moss_search_outside");
        tokio::fs::write(outside.join("secrets.txt"), "spectre-of-a-secret\n")
            .await
            .unwrap();
        tokio::fs::create_dir_all(space.join("notes")).await.unwrap();
        tokio::fs::write(space.join("notes").join("kept.txt"), "spectre inside the space\n")
            .await
            .unwrap();
        tokio::fs::symlink(outside.join("secrets.txt"), space.join("escape.txt"))
            .await
            .unwrap();

        let result = search(&space, "spectre").await;
        assert!(
            result.contains("notes/kept.txt:1: spectre inside the space"),
            "a normal nested file must still match: {result}"
        );
        assert!(
            !result.contains("spectre-of-a-secret"),
            "a link out of the Space must not be read: {result}"
        );
        assert!(
            result.contains("not searched, because they point outside this Space: escape.txt"),
            "the search must say what it did not look in: {result}"
        );

        let _ = tokio::fs::remove_dir_all(&space).await;
        let _ = tokio::fs::remove_dir_all(&outside).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_that_stays_inside_the_space_is_searched() {
        let space = temp_dir("moss_search_inner_link");
        tokio::fs::create_dir_all(space.join("real")).await.unwrap();
        tokio::fs::write(space.join("real").join("page.txt"), "spectre from a link\n")
            .await
            .unwrap();
        tokio::fs::symlink(space.join("real"), space.join("alias")).await.unwrap();

        let result = search(&space, "spectre").await;
        assert!(result.contains("spectre from a link"), "unexpected result: {result}");
        assert!(!result.contains("not searched"), "nothing escaped: {result}");

        let _ = tokio::fs::remove_dir_all(&space).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn search_handles_internal_symlink_cycle() {
        let space = temp_dir("moss_search_cycle");
        tokio::fs::create_dir_all(space.join("a")).await.unwrap();
        tokio::fs::write(space.join("a").join("target.txt"), "unique-needle-xyz\n")
            .await
            .unwrap();
        tokio::fs::symlink(space.join("a"), space.join("a").join("loop"))
            .await
            .unwrap();

        let result = search(&space, "unique-needle-xyz").await;
        assert!(result.contains("a/target.txt:1: unique-needle-xyz"), "{result}");
        let _ = tokio::fs::remove_dir_all(&space).await;
    }

    #[tokio::test]
    async fn read_file_never_splits_multibyte_utf8_and_caps_large_files() {
        let space = temp_dir("moss_read_utf8");
        // MIN_READ_BYTES is 8192 bytes; 8192 % 3 == 2, so 3000 x 3-byte '中' (9000 bytes)
        // guarantees the cap lands inside a multi-byte UTF-8 character.
        let line = "中".repeat(3000);
        let file = space.join("utf8.txt");
        tokio::fs::write(&file, format!("{line}\nsecond line\n")).await.unwrap();

        let tool = read_file_tool();
        let mut args = HashMap::new();
        args.insert("path".to_string(), Value::String("utf8.txt".to_string()));
        let ctx = Arc::new(ToolContext {
            workspace_root: space.to_string_lossy().to_string(),
            cancel: CancellationToken::new(),
            session_id: "s".to_string(),
            space_id: None,
            bot_id: None,
            memory: None,
            bot_memory: None,
            context_tokens: Some(4096),
        });
        let outcome = (tool.execute)(args, ctx).await;
        assert!(outcome.ok);
        let text = outcome.result.as_str().unwrap();
        assert!(!text.contains('\u{FFFD}'), "must not contain replacement char");
        assert!(text.contains("[truncated: 8190 of 9013 bytes"), "expected char-boundary truncation: {text}");
        let _ = tokio::fs::remove_dir_all(&space).await;
    }

    #[tokio::test]
    async fn update_memory_bot_scope_refuses_when_bot_memory_missing() {
        let space = temp_dir("moss_mem_scope");
        let user_mem = Arc::new(crate::store::memory::MemoryStore::new(space.clone()));
        let tool = update_memory_tool();
        let mut args = HashMap::new();
        args.insert("scope".to_string(), Value::String("bot".to_string()));
        args.insert("text".to_string(), Value::String("secret bot note".to_string()));
        let ctx = Arc::new(ToolContext {
            workspace_root: space.to_string_lossy().to_string(),
            cancel: CancellationToken::new(),
            session_id: "s".to_string(),
            space_id: None,
            bot_id: None,
            memory: Some(user_mem.clone()),
            bot_memory: None,
            context_tokens: Some(32_768),
        });
        let outcome = (tool.execute)(args, ctx).await;
        assert!(!outcome.ok, "must refuse scope=bot when bot_memory is None");
        assert!(user_mem.read().await.is_empty(), "must not leak into user memory");
        let _ = tokio::fs::remove_dir_all(&space).await;
    }
}

