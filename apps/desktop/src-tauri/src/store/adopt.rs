//! The folder a previous build wrote, taken over once.
//!
//! The Electron build kept its conversations at `<config dir>/Moss Agent`, and this one keeps
//! them under the data directory its identifier names, so an upgrade started from an empty
//! window: the person's conversations, folders, bots and memory were all still on disk and
//! none of them were where the app now looked. Nothing failed, nothing was said, and the only
//! visible symptom was that a year of conversations had never happened.
//!
//! Three rules make the takeover safe rather than a second way to lose things.
//!
//! It only happens into a folder that is not already in use, so a running install is never
//! merged into by a stale copy, and a half-finished takeover simply finishes next launch. It
//! never overwrites: a file that already exists in the new folder is the app's own, and the
//! older one stays where it is. And it reads the old settings' version first, because a
//! `settings.json` from a newer build is a document this one refuses to write, and adopting
//! one would turn a working fresh install into an app that cannot save anything.
//!
//! What it does not take: the browser caches, `index.json` (the sidecar index this build
//! exists without), and the old encrypted secret store. The secrets are the one thing that
//! cannot cross. Electron encrypted them with a key inside its own profile, and the OS
//! keychain this build reads is keyed by `com.moss.agent` — so a copied blob would never
//! decrypt, and copying one would promise a key that is not there. A person who had one
//! re-enters it once.

use std::path::{Path, PathBuf};

use serde_json::Value;
use tokio::fs;

use crate::protocol::AdoptionReport;
use crate::store::settings::SETTINGS_VERSION;

/// What a takeover did, so the one caller can say something about it.
#[derive(Debug, PartialEq)]
pub enum Adopted {
    /// Nothing to take: the new folder is in use, or the old one holds nothing this build reads.
    Nothing,
    /// The old folder was left alone, with the reason in the person's terms.
    Left(String),
    /// The names copied, and the folder they came from.
    Copied { from: PathBuf, entries: Vec<String> },
}

impl Adopted {
    /// The report the window shows, or nothing when there was no legacy folder to act on.
    pub fn into_report(self) -> Option<AdoptionReport> {
        match self {
            Adopted::Nothing => None,
            Adopted::Left(reason) => Some(AdoptionReport::Left { reason }),
            Adopted::Copied { from, entries } => Some(AdoptionReport::Copied {
                from: from.to_string_lossy().to_string(),
                entries,
            }),
        }
    }
}

/// The entries worth moving, and the whole of what is looked at.
///
/// Named rather than globbed: the old folder is mostly a Chromium profile, and a copy that
/// took everything would move four hundred megabytes of caches into the new one.
const KEPT: &[&str] = &[
    "settings.json",
    "memory.md",
    "sessions",
    "bots",
    "rooms",
    "checkpoints",
    "plugins",
];

/// Where an Electron build of this app kept its data for the same install.
///
/// `config_dir` is the platform's application-configuration folder, which is the folder
/// Electron's `userData` hung beneath: `~/.config` on Linux, `Application Support` on macOS,
/// `Roaming AppData` on Windows.
pub fn legacy_dir_in(config_dir: &Path, name: &str) -> PathBuf {
    config_dir.join(name)
}

/// Takes the previous folder over, if there is one and the new folder is empty.
pub async fn adopt_legacy_data(active: &Path, legacy: &Path) -> Adopted {
    if !fs::metadata(legacy).await.map(|m| m.is_dir()).unwrap_or(false) {
        return Adopted::Nothing;
    }
    if in_use(active).await {
        return Adopted::Nothing;
    }
    let settings = legacy.join("settings.json");
    if fs::metadata(&settings).await.is_ok() {
        let text = match fs::read_to_string(&settings).await {
            Ok(text) => text,
            Err(err) => return Adopted::Left(format!("its settings could not be read: {err}")),
        };
        let version = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|doc| doc.get("version").and_then(Value::as_u64));
        match version {
            Some(v) if v <= u64::from(SETTINGS_VERSION) => {}
            Some(v) => {
                return Adopted::Left(format!(
                    "its settings were written by a newer build (version {v}), so this one left them where they are"
                ))
            }
            None => {
                return Adopted::Left(
                    "its settings are not in a shape this build reads, so they were left where they are"
                        .to_string(),
                )
            }
        }
    }

    let canon_legacy = match fs::canonicalize(legacy).await {
        Ok(p) => p,
        Err(err) => return Adopted::Left(format!("its folder could not be resolved: {err}")),
    };

    let mut entries = Vec::new();
    let mut errors = Vec::new();
    for name in KEPT {
        let from = legacy.join(name);
        if fs::symlink_metadata(&from).await.is_err() {
            continue;
        }
        let to = active.join(name);
        match copy_without_overwriting(&canon_legacy, &from, &to).await {
            Ok(true) => entries.push((*name).to_string()),
            Ok(false) => {}
            Err(err) => {
                eprintln!("[adopt] Failed to copy {name}: {err}");
                errors.push(format!("{name}: {err}"));
            }
        }
    }

    if !errors.is_empty() && entries.is_empty() {
        Adopted::Left(format!("copying legacy data failed ({})", errors.join("; ")))
    } else if entries.is_empty() {
        Adopted::Nothing
    } else {
        Adopted::Copied {
            from: legacy.to_path_buf(),
            entries,
        }
    }
}

/// A folder is in use once the app has written either of the two files it always writes.
async fn in_use(active: &Path) -> bool {
    fs::metadata(active.join("settings.json")).await.is_ok()
        || fs::metadata(active.join("sessions")).await.is_ok()
}

/// Copies a file or a tree, leaving every destination that already exists exactly as it is,
/// and skipping symlinks that resolve outside `canon_legacy`.
/// Returns `Ok(true)` if at least one file or directory was copied.
async fn copy_without_overwriting(
    canon_legacy: &Path,
    from: &Path,
    to: &Path,
) -> std::io::Result<bool> {
    if fs::metadata(to).await.is_ok() {
        return Ok(false);
    }
    let mut copied_any = false;
    let mut stack = vec![(from.to_path_buf(), to.to_path_buf())];
    while let Some((src, dst)) = stack.pop() {
        let sym_meta = fs::symlink_metadata(&src).await?;
        let effective_src = if sym_meta.file_type().is_symlink() {
            match fs::canonicalize(&src).await {
                Ok(target) if target.starts_with(canon_legacy) => target,
                _ => {
                    eprintln!("[adopt] Skipping symlink outside legacy folder: {}", src.display());
                    continue;
                }
            }
        } else {
            src
        };
        let meta = fs::metadata(&effective_src).await?;
        if meta.is_dir() {
            fs::create_dir_all(&dst).await?;
            copied_any = true;
            let mut rd = fs::read_dir(&effective_src).await?;
            while let Some(entry) = rd.next_entry().await? {
                let name = entry.file_name();
                /* The rail's own index from the old build: this store reads the files instead. */
                if name == "index.json" {
                    continue;
                }
                stack.push((entry.path(), dst.join(&name)));
            }
            continue;
        }
        if fs::metadata(&dst).await.is_ok() {
            continue;
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).await?;
        }
        fs::copy(&effective_src, &dst).await?;
        copied_any = true;
    }
    Ok(copied_any)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("moss_adopt_{prefix}_{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("temp dir");
            Self(dir)
        }
    }
    impl std::ops::Deref for TempDir {
        type Target = Path;
        fn deref(&self) -> &Self::Target {
            &self.0
        }
    }
    impl AsRef<Path> for TempDir {
        fn as_ref(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_dir(prefix: &str) -> TempDir {
        TempDir::new(prefix)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn skips_symlinks_escaping_legacy_dir() {
        let config = temp_dir("legacy-sym");
        let active = temp_dir("active-sym");
        let outside = temp_dir("outside-sym");
        let secret = outside.join("secret.txt");
        fs::write(&secret, "do not copy").await.unwrap();

        let legacy = legacy_dir_in(&config, "Moss Agent");
        fs::create_dir_all(legacy.join("sessions")).await.unwrap();
        fs::write(legacy.join("settings.json"), settings_at_version(4))
            .await
            .unwrap();
        tokio::fs::symlink(&secret, legacy.join("sessions").join("escape.jsonl"))
            .await
            .unwrap();

        let report = adopt_legacy_data(&active, &legacy).await;
        assert!(matches!(report, Adopted::Copied { .. }));
        assert!(
            fs::metadata(active.join("sessions").join("escape.jsonl")).await.is_err(),
            "escaping symlink must not be copied"
        );
    }

    fn settings_at_version(version: u32) -> String {
        format!("{{\"version\":{version},\"modelUrl\":\"http://127.0.0.1:8080/v1\"}}")
    }

    /// The install that arrived from an Electron build: conversations, folders and memory.
    #[tokio::test]
    async fn takes_the_folder_a_previous_build_wrote() {
        let config = temp_dir("legacy");
        let active = temp_dir("active");
        let legacy = legacy_dir_in(&config, "Moss Agent");
        fs::create_dir_all(legacy.join("sessions")).await.unwrap();
        fs::create_dir_all(legacy.join("bots").join("moss")).await.unwrap();
        fs::create_dir_all(legacy.join("Cache")).await.unwrap();
        fs::write(legacy.join("settings.json"), settings_at_version(4))
            .await
            .unwrap();
        fs::write(legacy.join("memory.md"), "- Their name is Tarlow.\n")
            .await
            .unwrap();
        fs::write(legacy.join("sessions").join("abc.jsonl"), "{\"type\":\"session.created\"}\n")
            .await
            .unwrap();
        fs::write(legacy.join("sessions").join("index.json"), "[]")
            .await
            .unwrap();
        fs::write(legacy.join("bots").join("moss").join("memory.md"), "- notes\n")
            .await
            .unwrap();
        fs::write(legacy.join("Cache").join("big.bin"), "cache")
            .await
            .unwrap();

        let report = adopt_legacy_data(&active, &legacy).await;
        let Adopted::Copied { entries, .. } = &report else {
            panic!("expected a copy, got {report:?}");
        };
        assert!(entries.contains(&"sessions".to_string()));
        assert!(entries.contains(&"settings.json".to_string()));

        let shown = fs::read_to_string(active.join("settings.json")).await.unwrap();
        assert!(shown.contains("\"version\":4"));
        let conversation = fs::read_to_string(active.join("sessions").join("abc.jsonl"))
            .await
            .unwrap();
        assert!(conversation.contains("session.created"));
        let nested = fs::read_to_string(active.join("bots").join("moss").join("memory.md"))
            .await
            .unwrap();
        assert_eq!(nested, "- notes\n");
        assert!(
            fs::metadata(active.join("sessions").join("index.json")).await.is_err(),
            "the old sidecar index is not carried over"
        );
        assert!(
            fs::metadata(active.join("Cache")).await.is_err(),
            "a browser cache is not part of the data"
        );
    }

    /// A second launch, or a person who already used the new build: nothing is touched.
    #[tokio::test]
    async fn leaves_an_install_that_is_already_in_use_alone() {
        let config = temp_dir("legacy-inuse");
        let active = temp_dir("active-inuse");
        let legacy = legacy_dir_in(&config, "Moss Agent");
        fs::create_dir_all(legacy.join("sessions")).await.unwrap();
        fs::write(legacy.join("settings.json"), settings_at_version(4))
            .await
            .unwrap();
        fs::write(legacy.join("sessions").join("old.jsonl"), "{}\n").await.unwrap();

        fs::write(active.join("settings.json"), "{\"version\":4,\"theme\":\"dark\"}")
            .await
            .unwrap();

        let report = adopt_legacy_data(&active, &legacy).await;
        assert_eq!(report, Adopted::Nothing);
        let kept = fs::read_to_string(active.join("settings.json")).await.unwrap();
        assert!(kept.contains("dark"), "the app's own settings were not replaced");
        assert!(fs::metadata(active.join("sessions")).await.is_err());
    }

    /// A document this build refuses to write is left where it is, with the reason given.
    #[tokio::test]
    async fn leaves_a_folder_a_newer_build_wrote() {
        let config = temp_dir("legacy-newer");
        let active = temp_dir("active-newer");
        let legacy = legacy_dir_in(&config, "Moss Agent");
        fs::create_dir_all(legacy.join("sessions")).await.unwrap();
        fs::write(legacy.join("settings.json"), settings_at_version(12))
            .await
            .unwrap();
        fs::write(legacy.join("sessions").join("a.jsonl"), "{}\n").await.unwrap();

        let report = adopt_legacy_data(&active, &legacy).await;
        let Adopted::Left(reason) = &report else {
            panic!("expected a refusal, got {report:?}");
        };
        assert!(reason.contains("version 12"), "unexpected reason: {reason}");
        assert!(fs::metadata(active.join("settings.json")).await.is_err());
        assert!(fs::metadata(active.join("sessions")).await.is_err());
    }

    /// An old folder that is not there at all is the ordinary first run.
    #[tokio::test]
    async fn does_nothing_when_there_is_no_previous_folder() {
        let config = temp_dir("legacy-absent");
        let active = temp_dir("active-absent");
        let legacy = legacy_dir_in(&config, "Moss Agent");
        let report = adopt_legacy_data(&active, &legacy).await;
        assert_eq!(report, Adopted::Nothing);
        assert!(report.into_report().is_none());
        assert!(fs::read_dir(&active).await.unwrap().next_entry().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn turns_a_takeover_into_the_notice_report() {
        let config = temp_dir("legacy-report");
        let active = temp_dir("active-report");
        let legacy = legacy_dir_in(&config, "Moss Agent");
        fs::create_dir_all(legacy.join("sessions")).await.unwrap();
        fs::write(legacy.join("settings.json"), settings_at_version(4))
            .await
            .unwrap();
        fs::write(legacy.join("memory.md"), "- notes\n").await.unwrap();
        fs::write(legacy.join("sessions").join("abc.jsonl"), "{}\n")
            .await
            .unwrap();

        let report = adopt_legacy_data(&active, &legacy).await.into_report();
        let Some(AdoptionReport::Copied { from, entries }) = report else {
            panic!("expected a copied report");
        };
        assert_eq!(from, legacy.to_string_lossy());
        assert!(entries.contains(&"settings.json".to_string()));
        assert!(entries.contains(&"sessions".to_string()));
        assert!(entries.contains(&"memory.md".to_string()));
    }

    #[tokio::test]
    async fn turns_a_skipped_takeover_into_a_reason_report() {
        let config = temp_dir("legacy-report-left");
        let active = temp_dir("active-report-left");
        let legacy = legacy_dir_in(&config, "Moss Agent");
        fs::create_dir_all(legacy.join("sessions")).await.unwrap();
        fs::write(legacy.join("settings.json"), settings_at_version(99))
            .await
            .unwrap();

        let report = adopt_legacy_data(&active, &legacy).await.into_report();
        let Some(AdoptionReport::Left { reason }) = report else {
            panic!("expected a left report");
        };
        assert!(reason.contains("version 99"), "unexpected reason: {reason}");
    }
}
