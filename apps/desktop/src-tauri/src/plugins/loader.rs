use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::fs;

use crate::protocol::PluginPreference;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginOrigin {
    User,
    Space,
}

impl PluginOrigin {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Space => "space",
        }
    }
}

#[derive(Debug, Deserialize)]
struct PluginManifest {
    name: String,
    version: Option<String>,
    description: Option<String>,
    main: String,
}

#[derive(Debug, Clone)]
pub struct DiscoveredPlugin {
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub origin: PluginOrigin,
    pub entry_path: Option<String>,
    pub entry_hash: Option<String>,
    pub requires_approval: bool,
    pub manifest_error: Option<String>,
}

pub fn plugin_preference_key(p: &DiscoveredPlugin) -> String {
    p.entry_path.clone().unwrap_or_else(|| p.name.clone())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginApprovalState {
    NotRequired,
    Approved,
    Unapproved,
    Modified,
}

pub fn plugin_approval_state(
    p: &DiscoveredPlugin,
    pref: Option<&PluginPreference>,
) -> PluginApprovalState {
    if !p.requires_approval {
        return PluginApprovalState::NotRequired;
    }
    if pref.and_then(|x| x.approved) != Some(true) {
        return PluginApprovalState::Unapproved;
    }
    if let (Some(hash), Some(fp)) = (&p.entry_hash, pref.and_then(|x| x.fingerprint.as_ref())) {
        if hash == fp {
            return PluginApprovalState::Approved;
        }
    }
    PluginApprovalState::Modified
}

fn valid_slug(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,63}$").unwrap());
    re.is_match(name)
}

pub async fn discover_plugins_in(root: &Path, origin: PluginOrigin) -> Vec<DiscoveredPlugin> {
    let Ok(mut rd) = fs::read_dir(root).await else {
        return Vec::new();
    };
    let requires_approval = origin == PluginOrigin::Space;
    let mut found = Vec::new();

    while let Ok(Some(entry)) = rd.next_entry().await {
        if !entry.file_type().await.map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        let dir = entry.path();
        let manifest_path = dir.join("moss-plugin.json");
        let Ok(raw) = fs::read_to_string(&manifest_path).await else {
            continue;
        };

        let manifest: PluginManifest = match serde_json::from_str(&raw) {
            Ok(m) => m,
            Err(_) => {
                found.push(DiscoveredPlugin {
                    name: dir_name,
                    version: None,
                    description: None,
                    origin,
                    entry_path: None,
                    entry_hash: None,
                    requires_approval,
                    manifest_error: Some("moss-plugin.json is not valid JSON.".to_string()),
                });
                continue;
            }
        };

        if !valid_slug(&manifest.name) || manifest.main.trim().is_empty() {
            found.push(DiscoveredPlugin {
                name: dir_name,
                version: None,
                description: None,
                origin,
                entry_path: None,
                entry_hash: None,
                requires_approval,
                manifest_error: Some("Invalid moss-plugin.json.".to_string()),
            });
            continue;
        }

        let entry_path = normalize_join(&dir, &manifest.main);
        let Ok(rel) = entry_path.strip_prefix(&dir) else {
            found.push(DiscoveredPlugin {
                name: manifest.name,
                version: None,
                description: None,
                origin,
                entry_path: None,
                entry_hash: None,
                requires_approval,
                manifest_error: Some("Plugin `main` path must stay inside its own folder.".to_string()),
            });
            continue;
        };
        if rel.as_os_str().is_empty() {
            found.push(DiscoveredPlugin {
                name: manifest.name,
                version: None,
                description: None,
                origin,
                entry_path: None,
                entry_hash: None,
                requires_approval,
                manifest_error: Some("Plugin `main` path must stay inside its own folder.".to_string()),
            });
            continue;
        }

        let entry_hash = match fs::read(&entry_path).await {
            Ok(bytes) => {
                let mut hasher = Sha256::new();
                hasher.update(&bytes);
                hex::encode(hasher.finalize())
            }
            Err(_) => {
                found.push(DiscoveredPlugin {
                    name: manifest.name,
                    version: None,
                    description: None,
                    origin,
                    entry_path: None,
                    entry_hash: None,
                    requires_approval,
                    manifest_error: Some("Plugin entry file could not be read.".to_string()),
                });
                continue;
            }
        };

        found.push(DiscoveredPlugin {
            name: manifest.name,
            version: manifest.version.filter(|s| !s.is_empty()),
            description: manifest.description,
            origin,
            entry_path: Some(entry_path.to_string_lossy().to_string()),
            entry_hash: Some(entry_hash),
            requires_approval,
            manifest_error: None,
        });
    }

    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

fn normalize_join(base: &Path, rel: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::Normal(s) => out.push(s),
            std::path::Component::RootDir | std::path::Component::Prefix(_) => {
                return PathBuf::from(rel);
            }
        }
    }
    out
}
