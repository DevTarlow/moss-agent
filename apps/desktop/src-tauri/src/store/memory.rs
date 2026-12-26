use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{LazyLock, OnceLock};

use regex::Regex;
use tokio::fs;

use crate::tools::paths::atomic_write;

pub const PERSON_SECTION: &str = "About the user";
pub const WORK_SECTION: &str = "About their work";
pub const NOTES_SECTION: &str = "Notes";
pub const MAX_MEMORY_CHARS: usize = 100_000;
const MAX_FACTS: usize = 5;

pub struct PersonalFact {
    pub key: String,
    pub section: String,
    pub text: String,
    pub existing: Regex,
}

pub struct MemoryStore {
    root: PathBuf,
}

impl MemoryStore {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn file_path(&self) -> String {
        self.root.join("memory.md").to_string_lossy().to_string()
    }

    pub async fn read(&self) -> String {
        fs::read_to_string(self.root.join("memory.md"))
            .await
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    }

    pub async fn save(&self, text: &str) -> Result<(), String> {
        if text.chars().count() > MAX_MEMORY_CHARS {
            return Err(format!(
                "That is {} characters. Memory is capped at {MAX_MEMORY_CHARS} because every turn carries it.",
                text.chars().count()
            ));
        }
        let body = text.trim();
        let out = if body.is_empty() {
            String::new()
        } else {
            format!("{body}\n")
        };
        atomic_write(&self.root.join("memory.md"), out.as_bytes())
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn add(&self, section: &str, bullet: &str) -> Result<(), String> {
        let body = self.read().await;
        let mut lines: Vec<String> = if body.is_empty() {
            Vec::new()
        } else {
            body.split('\n').map(str::to_string).collect()
        };
        let heading = format!("## {section}");
        let start = lines.iter().position(|l| l.trim() == heading);

        let Some(start_idx) = start else {
            if !lines.is_empty() {
                lines.push(String::new());
            }
            lines.push(heading);
            lines.push(String::new());
            lines.push(format!("- {bullet}"));
            return self.write_body(&lines.join("\n")).await;
        };

        let mut end = lines.len();
        for (i, line) in lines.iter().enumerate().skip(start_idx + 1) {
            if line.starts_with("## ") {
                end = i;
                break;
            }
        }
        let mut section_lines = lines[start_idx..end].to_vec();
        let mut insert_at = section_lines.len();
        while insert_at > 1 && section_lines[insert_at - 1].trim().is_empty() {
            insert_at -= 1;
        }
        section_lines.insert(insert_at, format!("- {bullet}"));

        let mut out = Vec::new();
        out.extend_from_slice(&lines[..start_idx]);
        out.extend(section_lines);
        out.extend_from_slice(&lines[end..]);
        self.write_body(&out.join("\n")).await
    }

    pub async fn replace_in(
        &self,
        section: &str,
        existing: &Regex,
        bullet: &str,
    ) -> Result<(), String> {
        let body = self.read().await;
        let kept: Vec<&str> = body
            .split('\n')
            .filter(|line| {
                if let Some(rest) = line.strip_prefix("- ") {
                    !existing.is_match(rest)
                } else {
                    true
                }
            })
            .collect();
        let filtered = kept.join("\n");
        if filtered != body {
            self.write_body(&filtered).await?;
        }
        self.add(section, bullet).await
    }

    async fn write_body(&self, body: &str) -> Result<(), String> {
        let out = format!("{}\n", body.trim_end());
        atomic_write(&self.root.join("memory.md"), out.as_bytes())
            .await
            .map_err(|e| e.to_string())
    }
}

fn clean(value: Option<&str>) -> Option<String> {
    let mut trimmed = value?.trim().to_string();
    if (trimmed.starts_with('"') && trimmed.ends_with('"'))
        || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
        || (trimmed.starts_with('“') && trimmed.ends_with('”'))
    {
        let mut chars = trimmed.chars();
        chars.next();
        chars.next_back();
        trimmed = chars.as_str().trim().to_string();
    }
    static TRAILING_RE: OnceLock<Regex> = OnceLock::new();
    let re = TRAILING_RE.get_or_init(|| {
        Regex::new(r"(?iu)[,;\s]+(?:re[a-z]{0,6}e?r|thanks?(?:\s+you)?|please|cheers|ok(?:ay)?)(?:\s+(?:that|this|it))?\.?$").unwrap()
    });
    for _ in 0..3 {
        let stripped = re.replace(&trimmed, "").trim().to_string();
        if stripped == trimmed {
            break;
        }
        trimmed = stripped;
    }
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn is_name(value: &str) -> bool {
    const NOT_A_NAME: &[&str] = &[
        "a", "an", "the", "my", "your", "his", "her", "their", "our", "not", "no", "still",
        "just", "actually", "really", "also", "only", "called", "named",
    ];
    let first = value
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase();
    if NOT_A_NAME.contains(&first.as_str()) {
        return false;
    }
    static NAME_SHAPE: OnceLock<Regex> = OnceLock::new();
    let re = NAME_SHAPE.get_or_init(|| Regex::new(r"^[\p{L}][\p{L}'’ -]{0,59}$").unwrap());
    re.is_match(value)
}

fn split_clauses(text: &str) -> Vec<&str> {
    // Splits on newlines, !?; and `and` followed by first-person pronoun, or `.` followed by starter.
    let mut clauses = Vec::new();
    for line in text.split('\n') {
        for part in line.split(['!', '?', ';']) {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                clauses.push(trimmed);
            }
        }
    }
    clauses
}

pub fn personal_facts_in(text: &str) -> Vec<PersonalFact> {
    static NAME_RE: OnceLock<Regex> = OnceLock::new();
    static CALL_ME_RE: OnceLock<Regex> = OnceLock::new();
    static AGE_RE: OnceLock<Regex> = OnceLock::new();
    static BIRTHDAY_RE: OnceLock<Regex> = OnceLock::new();
    static LOCATION_RE: OnceLock<Regex> = OnceLock::new();
    static ORIGIN_RE: OnceLock<Regex> = OnceLock::new();
    static WORK_RE: OnceLock<Regex> = OnceLock::new();
    static RELATION_RE: OnceLock<Regex> = OnceLock::new();
    static FAV_RE: OnceLock<Regex> = OnceLock::new();

    static EXISTING_NAME_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?iu)^The user(?:['’]s)? name is ").unwrap());
    static EXISTING_AGE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^The user is \d+ years old").unwrap());
    static EXISTING_BIRTHDAY_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?iu)^The user(?:['’]s)? birthday is ").unwrap());
    static EXISTING_LOCATION_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?iu)^The user lives in ").unwrap());
    static EXISTING_ORIGIN_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?iu)^The user is from ").unwrap());
    static EXISTING_WORK_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?iu)^The user works at ").unwrap());

    let name_re = NAME_RE.get_or_init(|| Regex::new(r"(?iu)\b(?:my|our)\s+name(?:['’]s|\s+is)\s+([^,.;!?\n]{1,60})").unwrap());
    let call_me_re = CALL_ME_RE.get_or_init(|| Regex::new(r"(?iu)\bcall me\s+([^,.;!?\n]{1,60})").unwrap());
    let age_re = AGE_RE.get_or_init(|| Regex::new(r"(?iu)\bi(?:['’]m|\s+am)\s+(\d{1,3})\s*(?:years?\s*old|yo)\b").unwrap());
    let birthday_re = BIRTHDAY_RE.get_or_init(|| Regex::new(r"(?iu)\b(?:my|our)\s+birthday\s+is\s+([^\n;!?]{3,60})").unwrap());
    let location_re = LOCATION_RE.get_or_init(|| Regex::new(r"(?iu)\b(?:i|we)\s+live\s+in\s+([^\n;!?]{2,60})").unwrap());
    let origin_re = ORIGIN_RE.get_or_init(|| Regex::new(r"(?iu)\bi(?:['’]m|\s+am)\s+from\s+([^\n;!?]{2,60})").unwrap());
    let work_re = WORK_RE.get_or_init(|| Regex::new(r"(?iu)\b(?:i|we)\s+work\s+(?:at|for)\s+([^\n;!?]{2,60})").unwrap());
    let relation_re = RELATION_RE.get_or_init(|| Regex::new(r"(?iu)\b(?:my|our)\s+(partner|wife|husband|girlfriend|boyfriend|fianc[ée]e?|son|daughter|child|kid|dog|cat|pet|mother|mom|mum|father|dad|brother|sister|friend)(?:['’]s\s+name\s+is|\s+is\s+called|\s+is\s+named|['’]s\s+called)\s+([^,.;!?\n]{1,60})").unwrap());
    let fav_re = FAV_RE.get_or_init(|| Regex::new(r"(?iu)\b(?:my|our)\s+(?:favourite|favorite)\s+([^.;!?\n]{1,40}?)\s+(?:is|are)\s+([^\n;!?]{1,120})").unwrap());

    const NOT_A_PLACE: &[&str] = &["here", "there", "this", "that"];
    let mut facts = Vec::new();
    let mut seen = HashSet::new();

    let mut push_fact = |fact: PersonalFact| {
        if seen.contains(&fact.key) || facts.len() >= MAX_FACTS {
            return;
        }
        seen.insert(fact.key.clone());
        facts.push(fact);
    };

    for raw in split_clauses(text) {
        let Some(clause) = clean(Some(raw)) else { continue };

        if let Some(name) = name_re
            .captures(&clause)
            .and_then(|c| clean(c.get(1).map(|m| m.as_str())))
            .or_else(|| {
                call_me_re
                    .captures(&clause)
                    .and_then(|c| clean(c.get(1).map(|m| m.as_str())))
            })
        {
            if is_name(&name) {
                push_fact(PersonalFact {
                    key: "name".to_string(),
                    section: PERSON_SECTION.to_string(),
                    text: format!("The user's name is {name}."),
                    existing: EXISTING_NAME_RE.clone(),
                });
            }
        }

        if let Some(age) = age_re
            .captures(&clause)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<u32>().ok())
        {
            push_fact(PersonalFact {
                key: "age".to_string(),
                section: PERSON_SECTION.to_string(),
                text: format!("The user is {age} years old."),
                existing: EXISTING_AGE_RE.clone(),
            });
        }

        if let Some(birthday) = birthday_re
            .captures(&clause)
            .and_then(|c| clean(c.get(1).map(|m| m.as_str())))
        {
            push_fact(PersonalFact {
                key: "birthday".to_string(),
                section: PERSON_SECTION.to_string(),
                text: format!("The user's birthday is {birthday}."),
                existing: EXISTING_BIRTHDAY_RE.clone(),
            });
        }

        if let Some(place) = location_re
            .captures(&clause)
            .and_then(|c| clean(c.get(1).map(|m| m.as_str())))
        {
            if !NOT_A_PLACE.contains(&place.to_lowercase().as_str()) {
                push_fact(PersonalFact {
                    key: "location".to_string(),
                    section: PERSON_SECTION.to_string(),
                    text: format!("The user lives in {place}."),
                    existing: EXISTING_LOCATION_RE.clone(),
                });
            }
        }

        if let Some(origin) = origin_re
            .captures(&clause)
            .and_then(|c| clean(c.get(1).map(|m| m.as_str())))
        {
            if !NOT_A_PLACE.contains(&origin.to_lowercase().as_str()) {
                push_fact(PersonalFact {
                    key: "origin".to_string(),
                    section: PERSON_SECTION.to_string(),
                    text: format!("The user is from {origin}."),
                    existing: EXISTING_ORIGIN_RE.clone(),
                });
            }
        }

        if let Some(employer) = work_re
            .captures(&clause)
            .and_then(|c| clean(c.get(1).map(|m| m.as_str())))
        {
            push_fact(PersonalFact {
                key: "work".to_string(),
                section: WORK_SECTION.to_string(),
                text: format!("The user works at {employer}."),
                existing: EXISTING_WORK_RE.clone(),
            });
        }

        if let Some(caps) = relation_re.captures(&clause) {
            if let (Some(who), Some(named)) = (
                caps.get(1).map(|m| m.as_str().to_lowercase()),
                clean(caps.get(2).map(|m| m.as_str())),
            ) {
                let pat = format!("(?iu)^The user's {} is called ", regex::escape(&who));
                push_fact(PersonalFact {
                    key: format!("relation:{who}"),
                    section: PERSON_SECTION.to_string(),
                    text: format!("The user's {who} is called {named}."),
                    existing: Regex::new(&pat).unwrap(),
                });
            }
        }

        if let Some(caps) = fav_re.captures(&clause) {
            if let (Some(thing), Some(value)) = (
                clean(caps.get(1).map(|m| m.as_str())).map(|s| s.to_lowercase()),
                clean(caps.get(2).map(|m| m.as_str())),
            ) {
                let pat = format!("(?iu)^The user's favourite {} is ", regex::escape(&thing));
                push_fact(PersonalFact {
                    key: format!("favourite:{thing}"),
                    section: PERSON_SECTION.to_string(),
                    text: format!("The user's favourite {thing} is {value}."),
                    existing: Regex::new(&pat).unwrap(),
                });
            }
        }
    }

    facts
}

pub async fn capture_personal(store: &MemoryStore, text: &str) {
    let facts = personal_facts_in(text);
    if facts.is_empty() {
        return;
    }
    let body = store.read().await;
    for fact in facts {
        let already = body
            .split('\n')
            .any(|line| line.strip_prefix("- ") == Some(fact.text.as_str()));
        if already {
            continue;
        }
        let replaces = body
            .split('\n')
            .any(|line| line.strip_prefix("- ").is_some_and(|rest| fact.existing.is_match(rest)));
        if replaces {
            let _ = store
                .replace_in(&fact.section, &fact.existing, &fact.text)
                .await;
        } else {
            let _ = store.add(&fact.section, &fact.text).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn captures_and_replaces_personal_facts() {
        let dir = std::env::temp_dir().join(format!("moss_mem_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = MemoryStore::new(dir.clone());

        capture_personal(&store, "Hi, my name is Alice; I'm 30 years old; I live in Oslo!").await;
        let first = store.read().await;
        assert!(first.contains("The user's name is Alice."), "{first}");
        assert!(first.contains("The user is 30 years old."), "{first}");
        assert!(first.contains("The user lives in Oslo."), "{first}");

        capture_personal(&store, "Actually call me Bob").await;
        let second = store.read().await;
        assert!(second.contains("The user's name is Bob."), "{second}");
        assert!(!second.contains("Alice"), "old name replaced: {second}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
