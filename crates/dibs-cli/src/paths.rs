//! Turning paths typed on the command line into repository-relative paths,
//! the form entity ids use.

use std::path::{Component, Path, PathBuf};

use anyhow::{Context, bail};
use dibs_core::Repo;

/// The repository around the current directory, if there is one.
///
/// A bare repository has no working tree, and the core finds repositories
/// by their working tree. Commands that only read revisions (`index --rev`,
/// `footprint --base --head`) still have to work in one, because simon
/// coordinates a bare repository. For those, Git is pointed at the bare
/// directory for the rest of this process with `GIT_DIR`, and the bare
/// directory stands in as the working tree, which nothing then reads.
pub fn repo_here() -> Option<Repo> {
    if let Ok(repo) = Repo::discover(Path::new(".")) {
        return Some(repo);
    }
    let bare = std::process::Command::new("git")
        .args(["rev-parse", "--is-bare-repository", "--absolute-git-dir"])
        .output()
        .ok()
        .filter(|out| out.status.success())?;
    let text = String::from_utf8_lossy(&bare.stdout).to_string();
    let mut lines = text.lines();
    if lines.next() != Some("true") {
        return None;
    }
    let git_dir = lines.next()?.to_string();
    // SAFETY: called from the main thread before any other thread exists;
    // the variables are read by the Git child processes started after this.
    unsafe {
        std::env::set_var("GIT_DIR", &git_dir);
        std::env::set_var("GIT_WORK_TREE", &git_dir);
    }
    Repo::discover(Path::new(&git_dir)).ok()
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
