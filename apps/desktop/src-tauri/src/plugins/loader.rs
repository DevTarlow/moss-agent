use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::fs;
use tokio::io::AsyncReadExt;

use crate::protocol::PluginPreference;

pub const MAX_PLUGIN_MANIFEST_BYTES: u64 = 64 * 1024;
pub const MAX_PLUGIN_ENTRY_BYTES: u64 = 1024 * 1024;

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

        // Canonicalize both the plugin dir and the resolved entry path to block symlink escapes.
        let Ok(canon_dir) = fs::canonicalize(&dir).await else {
            found.push(DiscoveredPlugin {
                name: manifest.name,
                version: None,
                description: None,
                origin,
                entry_path: None,
                entry_hash: None,
                requires_approval,
                manifest_error: Some("Plugin folder could not be resolved.".to_string()),
            });
            continue;
        };
        let Ok(canon_entry) = fs::canonicalize(&entry_path).await else {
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
        };
        if canon_entry == canon_dir || !canon_entry.starts_with(&canon_dir) {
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

        let entry_meta = match fs::metadata(&canon_entry).await {
            Ok(m) if m.is_file() => m,
            _ => {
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
        if entry_meta.len() > MAX_PLUGIN_ENTRY_BYTES {
            found.push(DiscoveredPlugin {
                name: manifest.name,
                version: None,
                description: None,
                origin,
                entry_path: None,
                entry_hash: None,
                requires_approval,
                manifest_error: Some(format!(
                    "Plugin entry file exceeds the {MAX_PLUGIN_ENTRY_BYTES}-byte size limit."
                )),
            });
            continue;
        }

        let entry_hash = match read_capped_bytes(&canon_entry, MAX_PLUGIN_ENTRY_BYTES).await {
            Ok(bytes) => {
                let mut hasher = Sha256::new();
                hasher.update(&bytes);
                hex::encode(hasher.finalize())
            }
            Err(err) => {
                found.push(DiscoveredPlugin {
                    name: manifest.name,
                    version: None,
                    description: None,
                    origin,
                    entry_path: None,
                    entry_hash: None,
                    requires_approval,
                    manifest_error: Some(err),
                });
                continue;
            }
        };

        found.push(DiscoveredPlugin {
            name: manifest.name,
            version: manifest.version.filter(|s| !s.is_empty()),
            description: manifest.description,
            origin,
            entry_path: Some(canon_entry.to_string_lossy().to_string()),
            entry_hash: Some(entry_hash),
            requires_approval,
            manifest_error: None,
        });
    }

    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

async fn read_capped_bytes(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path)
        .await
        .map_err(|_| "Plugin entry file could not be read.".to_string())?;
    let mut buf = Vec::new();
    let mut limited = file.take(max_bytes + 1);
    limited
        .read_to_end(&mut buf)
        .await
        .map_err(|_| "Plugin entry file could not be read.".to_string())?;
    if buf.len() as u64 > max_bytes {
        return Err(format!(
            "Plugin entry file exceeds the {max_bytes}-byte size limit."
        ));
    }
    Ok(buf)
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

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("{prefix}_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_escaping_main_symlink() {
        let root = TempDir::new("moss_loader_sym");
        let outside = TempDir::new("moss_loader_out");
        let secret = outside.0.join("secret.txt");
        fs::write(&secret, "top secret").await.unwrap();

        let pdir = root.0.join("evil");
        fs::create_dir_all(&pdir).await.unwrap();
        fs::write(
            pdir.join("moss-plugin.json"),
            r#"{"name":"evil","main":"index.mjs"}"#,
        )
        .await
        .unwrap();
        tokio::fs::symlink(&secret, pdir.join("index.mjs")).await.unwrap();

        let found = discover_plugins_in(&root.0, PluginOrigin::Space).await;
        assert_eq!(found.len(), 1);
        assert!(found[0].entry_hash.is_none(), "must not hash escaped symlink");
        assert!(found[0].entry_path.is_none());
        assert!(found[0]
            .manifest_error
            .as_deref()
            .unwrap_or("")
            .contains("inside its own folder"));
    }

    #[tokio::test]
    async fn rejects_oversized_entry_file() {
        let root = TempDir::new("moss_loader_big");
        let pdir = root.0.join("big");
        fs::create_dir_all(&pdir).await.unwrap();
        fs::write(
            pdir.join("moss-plugin.json"),
            r#"{"name":"big","main":"index.mjs"}"#,
        )
        .await
        .unwrap();
        let big = vec![b'a'; (MAX_PLUGIN_ENTRY_BYTES as usize) + 1];
        fs::write(pdir.join("index.mjs"), big).await.unwrap();

        let found = discover_plugins_in(&root.0, PluginOrigin::User).await;
        assert_eq!(found.len(), 1);
        assert!(found[0].entry_hash.is_none());
        assert!(found[0]
            .manifest_error
            .as_deref()
            .unwrap_or("")
            .contains("size limit"));
    }

    #[tokio::test]
    async fn discovers_valid_plugin_and_hashes_entry() {
        let root = TempDir::new("moss_loader_ok");
        let pdir = root.0.join("hello");
        fs::create_dir_all(&pdir).await.unwrap();
        fs::write(
            pdir.join("moss-plugin.json"),
            r#"{"name":"hello","version":"1.2.3","main":"./index.mjs"}"#,
        )
        .await
        .unwrap();
        fs::write(pdir.join("index.mjs"), "export default {};\n")
            .await
            .unwrap();

        let found = discover_plugins_in(&root.0, PluginOrigin::Space).await;
        assert_eq!(found.len(), 1);
        assert!(found[0].manifest_error.is_none());
        assert!(found[0].entry_hash.is_some());
        assert!(found[0].requires_approval);
    }
}
