use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
use tokio::fs;

pub const MAX_NOTES_CHARS: usize = 2000;
pub const MAX_SKILLS: usize = 12;
pub const MAX_SKILL_DESCRIPTION: usize = 120;

#[derive(Debug, Clone)]
pub struct SpaceSkill {
    pub name: String,
    pub description: String,
    pub path: String,
}

#[derive(Debug, Clone, Default)]
pub struct SpaceNotes {
    pub notes: Option<String>,
    pub skills: Vec<SpaceSkill>,
    pub more: Option<usize>,
}

pub async fn read_space_notes(root: &str) -> SpaceNotes {
    let root_path = Path::new(root);
    let notes_path = root_path.join("AGENTS.md");
    let (notes, (skills, more)) = tokio::join!(
        read_capped(&notes_path, MAX_NOTES_CHARS),
        read_skills(root_path),
    );
    SpaceNotes {
        notes,
        skills,
        more,
    }
}

async fn read_capped(path: &Path, limit: usize) -> Option<String> {
    let body = fs::read_to_string(path).await.ok()?;
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    let count = trimmed.chars().count();
    if count <= limit {
        return Some(trimmed.to_string());
    }
    let cut: String = trimmed.chars().take(limit).collect();
    Some(format!(
        "{}\n\n(cut at {limit} characters of {count}. Read the whole file with read_file when the details matter.)",
        cut.trim_end()
    ))
}

async fn read_skills(root: &Path) -> (Vec<SpaceSkill>, Option<usize>) {
    let folder = root.join(".agents").join("skills");
    let Ok(mut rd) = fs::read_dir(&folder).await else {
        return (Vec::new(), None);
    };
    let mut names = Vec::new();
    while let Ok(Some(entry)) = rd.next_entry().await {
        if entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
            names.push(entry.file_name().to_string_lossy().to_string());
        }
    }
    names.sort();
    let total = names.len();
    let mut listed = Vec::new();
    for name in names.into_iter().take(MAX_SKILLS) {
        let rel = format!(".agents/skills/{name}/SKILL.md");
        let Ok(body) = fs::read_to_string(root.join(&rel)).await else {
            continue;
        };
        listed.push(SpaceSkill {
            description: describe_skill(&body, &name),
            name,
            path: rel,
        });
    }
    let more = if total > listed.len() && !listed.is_empty() {
        Some(total - listed.len())
    } else {
        None
    };
    (listed, more)
}

fn describe_skill(body: &str, name: &str) -> String {
    static FRONT_RE: OnceLock<Regex> = OnceLock::new();
    static DESC_RE: OnceLock<Regex> = OnceLock::new();
    let front_re = FRONT_RE.get_or_init(|| Regex::new(r"^---\r?\n([\s\S]*?)\r?\n---").unwrap());
    let desc_re = DESC_RE.get_or_init(|| Regex::new(r"(?m)^description:\s*(.+)$").unwrap());
    if let Some(caps) = front_re.captures(body) {
        if let Some(inner) = caps.get(1) {
            if let Some(field) = desc_re.captures(inner.as_str()) {
                if let Some(m) = field.get(1) {
                    return cut_desc(m.as_str());
                }
            }
        }
    }
    for line in body.lines() {
        let text = line.trim();
        if text.is_empty() || text == "---" {
            continue;
        }
        if text.starts_with('#') {
            return cut_desc(text.trim_start_matches('#').trim());
        }
        return cut_desc(text);
    }
    name.to_string()
}

fn cut_desc(text: &str) -> String {
    let flat = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|c| c == '"' || c == '\'')
        .trim()
        .to_string();
    if flat.chars().count() <= MAX_SKILL_DESCRIPTION {
        flat
    } else {
        let head: String = flat.chars().take(MAX_SKILL_DESCRIPTION - 1).collect();
        format!("{}…", head.trim_end())
    }
}
