//! Turning paths typed on the command line into repository-relative paths,
//! the form entity ids use.

use std::path::{Component, Path, PathBuf};

use anyhow::{Context, bail};
use dibs_core::Repo;

/// The repository around the current directory, if there is one.
pub fn repo_here() -> Option<Repo> {
    Repo::discover(Path::new(".")).ok()
}

/// `path`, as typed relative to the current directory, relative to the top
/// of `repo` and with `/` separators. The file does not have to exist: it
/// may be a path in another commit.
pub fn in_repo(repo: &Repo, path: &str) -> anyhow::Result<String> {
    let cwd = std::env::current_dir().context("cannot read the current directory")?;
    let root = repo
        .root()
        .canonicalize()
        .with_context(|| format!("cannot resolve {}", repo.root().display()))?;
    let cwd = cwd.canonicalize().unwrap_or(cwd);
    let absolute = normalize(&cwd.join(path));
    let Ok(relative) = absolute.strip_prefix(&root) else {
        bail!("{path} is outside the repository at {}", root.display());
    };
    let parts: Vec<&str> = relative
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<_>>()
        .with_context(|| format!("{path} is not valid UTF-8"))?;
    Ok(parts.join("/"))
}

/// Resolve `.` and `..` without touching the file system.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_resolves_dots() {
        assert_eq!(normalize(Path::new("/a/b/../c/./d")), Path::new("/a/c/d"));
        assert_eq!(normalize(Path::new("/a/../../b")), Path::new("/b"));
    }
}
