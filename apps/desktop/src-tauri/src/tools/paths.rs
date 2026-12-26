use std::path::{Component, Path, PathBuf};
use tokio::fs;
use tokio::io::AsyncWriteExt;

pub(crate) async fn atomic_write(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).await?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let tmp = parent.join(format!(".{name}.tmp.{}", uuid::Uuid::new_v4()));
    let write_res: std::io::Result<()> = async {
        let mut f = fs::File::create(&tmp).await?;
        f.write_all(data).await?;
        f.sync_all().await?;
        Ok(())
    }
    .await;
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp).await;
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path).await {
        let _ = fs::remove_file(&tmp).await;
        return Err(err);
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PathOutsideWorkspaceError(pub String);

impl std::fmt::Display for PathOutsideWorkspaceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "\"{}\" is outside the folder this agent may touch. Only files inside it can be read or changed.",
            self.0
        )
    }
}

impl std::error::Error for PathOutsideWorkspaceError {}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

fn realpath_or_nearest_ancestor<'a>(
    target: &'a Path,
    depth: usize,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = std::io::Result<PathBuf>> + Send + 'a>> {
    Box::pin(async move {
        if depth > 64 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Too many levels of symbolic links.",
            ));
        }
        match fs::canonicalize(target).await {
            Ok(p) => Ok(p),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let Some(parent) = target.parent() else {
                    return Ok(target.to_path_buf());
                };
                if parent == target || parent.as_os_str().is_empty() {
                    return Ok(target.to_path_buf());
                }
                let resolved_parent = realpath_or_nearest_ancestor(parent, depth + 1).await?;

                // Dangling symlink check: read_link succeeds on dangling symlinks!
                if let Ok(link_target) = fs::read_link(target).await {
                    let through = if link_target.is_absolute() {
                        link_target
                    } else {
                        normalize_lexical(&resolved_parent.join(link_target))
                    };
                    return realpath_or_nearest_ancestor(&through, depth + 1).await;
                }

                match target.file_name() {
                    Some(name) => Ok(resolved_parent.join(name)),
                    None => Ok(resolved_parent),
                }
            }
            Err(err) => Err(err),
        }
    })
}

pub async fn resolve_inside_workspace(
    root: &Path,
    candidate: &str,
) -> Result<PathBuf, String> {
    let abs_root = realpath_or_nearest_ancestor(&normalize_lexical(root), 0)
        .await
        .map_err(|e| e.to_string())?;
    let cand_path = Path::new(candidate);
    let requested = if cand_path.is_absolute() {
        normalize_lexical(cand_path)
    } else {
        normalize_lexical(&abs_root.join(cand_path))
    };
    let resolved = realpath_or_nearest_ancestor(&requested, 0)
        .await
        .map_err(|e| e.to_string())?;

    if resolved == abs_root || resolved.starts_with(&abs_root) {
        Ok(resolved)
    } else {
        Err(PathOutsideWorkspaceError(candidate.to_string()).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn blocks_parent_traversal_and_outside_paths() {
        let dir = std::env::temp_dir().join(format!("moss_path_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).await.unwrap();
        let err = resolve_inside_workspace(&dir, "../outside.txt").await.unwrap_err();
        assert!(err.contains("outside the folder"));
        let err2 = resolve_inside_workspace(&dir, "/etc/passwd").await.unwrap_err();
        assert!(err2.contains("outside the folder"));
        let ok = resolve_inside_workspace(&dir, "sub/new.txt").await.unwrap();
        assert!(ok.starts_with(fs::canonicalize(&dir).await.unwrap()));
        let _ = fs::remove_dir_all(&dir).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn blocks_dangling_symlink_escape() {
        let dir = std::env::temp_dir().join(format!("moss_sym_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).await.unwrap();
        let link = dir.join("escape");
        tokio::fs::symlink("/tmp/definitely_outside_moss_12345", &link)
            .await
            .unwrap();
        let err = resolve_inside_workspace(&dir, "escape").await.unwrap_err();
        assert!(err.contains("outside the folder"));
        let _ = fs::remove_dir_all(&dir).await;
    }
}
