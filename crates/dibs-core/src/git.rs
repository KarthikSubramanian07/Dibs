//! Reading Git repositories by running the `git` command.
//!
//! Dibs never links a Git library. The `git` on the path is the one the
//! team already uses, with their configuration, and its plumbing output is
//! stable. Every call here is read-only and runs with
//! `--no-optional-locks`, so it never contends with an agent that is
//! committing in the same repository.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

/// What can go wrong when talking to Git.
#[derive(Debug, thiserror::Error)]
pub enum GitError {
    /// The `git` program could not be started, or a pipe to it broke.
    #[error("cannot run git: {0}")]
    Io(#[from] std::io::Error),
    /// Git ran and reported failure.
    #[error("git {args} failed: {stderr}")]
    Failed {
        /// The arguments of the failed command.
        args: String,
        /// What Git printed on standard error.
        stderr: String,
    },
    /// Git printed something this module does not understand.
    #[error("unexpected output from git: {0}")]
    Protocol(String),
    /// A path that cannot be used in an entity id or a batch request.
    #[error("unsupported path {0:?}: paths must be UTF-8 without newlines")]
    Path(String),
}

/// A Git repository with a working tree.
#[derive(Clone, Debug)]
pub struct Repo {
    root: PathBuf,
}

/// One changed path between two trees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChangedPath {
    /// The status letter Git reports: `A`, `M`, `D` or `T`. Renames are
    /// turned off, so a rename shows as a `D` and an `A`.
    pub status: char,
    /// Repository-relative path.
    pub path: String,
    /// The file mode before the change, 0 when the path did not exist.
    pub old_mode: u32,
    /// The file mode after the change, 0 when the path no longer exists.
    pub new_mode: u32,
}

/// The mode of a submodule: the path names a commit, not a file.
pub const SUBMODULE: u32 = 0o160000;

impl Repo {
    /// Find the repository that contains `dir`.
    pub fn discover(dir: &Path) -> Result<Repo, GitError> {
        let out = run(dir, &["rev-parse", "--show-toplevel"])?;
        let root = String::from_utf8_lossy(&out)
            .trim_end_matches('\n')
            .to_string();
        Ok(Repo {
            root: PathBuf::from(root),
        })
    }

    /// The top of the working tree.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve a revision to a full object id. Fails if it does not exist.
    pub fn resolve(&self, rev: &str) -> Result<String, GitError> {
        let out = run(
            &self.root,
            &["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
        )
        .map_err(|e| match e {
            GitError::Failed { args, .. } => GitError::Failed {
                args,
                stderr: format!("unknown revision {rev}"),
            },
            other => other,
        })?;
        Ok(String::from_utf8_lossy(&out).trim().to_string())
    }

    /// Paths that differ between `base` and `head`, or between `base` and
    /// the working tree when `head` is `None`. Untracked files that are not
    /// ignored count as added in the working tree case, because an agent's
    /// new file is part of its change before it is committed.
    pub fn changed_paths(
        &self,
        base: &str,
        head: Option<&str>,
    ) -> Result<Vec<ChangedPath>, GitError> {
        let mut args = vec![
            "diff",
            "--raw",
            "-z",
            "--no-renames",
            // Overrides `ignore` in .gitmodules, which can hide a new commit.
            "--ignore-submodules=dirty",
            "--end-of-options",
            base,
        ];
        if let Some(head) = head {
            args.push(head);
        }
        args.push("--");
        let out = run(&self.root, &args)?;
        let mut fields = out.split(|&b| b == 0).filter(|f| !f.is_empty());
        let mut changed = Vec::new();
        while let Some(record) = fields.next() {
            let path = fields
                .next()
                .ok_or_else(|| GitError::Protocol("status without a path".to_string()))?;
            let (old_mode, new_mode, status) = raw_record(record)
                .ok_or_else(|| GitError::Protocol(String::from_utf8_lossy(record).into_owned()))?;
            changed.push(ChangedPath {
                status,
                path: utf8_path(path)?,
                old_mode,
                new_mode,
            });
        }
        if head.is_none() {
            let out = run(
                &self.root,
                &["ls-files", "-z", "--others", "--exclude-standard"],
            )?;
            for path in out.split(|&b| b == 0).filter(|f| !f.is_empty()) {
                changed.push(ChangedPath {
                    status: 'A',
                    path: utf8_path(path)?,
                    old_mode: 0,
                    new_mode: 0o100644,
                });
            }
        }
        changed.sort_by(|a, b| a.path.cmp(&b.path));
        changed.dedup_by(|a, b| a.path == b.path);
        Ok(changed)
    }

    /// Files under `pathspecs` (everything when empty), at `rev` or in the
    /// working tree. The working tree listing is tracked files plus
    /// untracked files that are not ignored.
    pub fn list_files(
        &self,
        rev: Option<&str>,
        pathspecs: &[String],
    ) -> Result<Vec<String>, GitError> {
        let mut args: Vec<&str> = match rev {
            Some(rev) => vec![
                "ls-tree",
                "-r",
                "-z",
                "--name-only",
                "--full-tree",
                "--end-of-options",
                rev,
            ],
            None => vec![
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
                "--full-name",
            ],
        };
        args.push("--");
        args.extend(pathspecs.iter().map(String::as_str));
        let out = run(&self.root, &args)?;
        let mut files = out
            .split(|&b| b == 0)
            .filter(|f| !f.is_empty())
            .map(utf8_path)
            .collect::<Result<Vec<_>, _>>()?;
        files.sort();
        files.dedup();
        Ok(files)
    }

    /// Read a file from the working tree the way Git would store it: the
    /// bytes of a regular file, the target of a symbolic link. `None` when
    /// the path is missing or is a directory.
    pub fn read_worktree(&self, path: &str) -> Result<Option<Vec<u8>>, GitError> {
        let full = self.root.join(path);
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            return Ok(None);
        };
        if meta.file_type().is_symlink() {
            let target = std::fs::read_link(&full)?;
            Ok(Some(target.to_string_lossy().into_owned().into_bytes()))
        } else if meta.is_file() {
            Ok(Some(std::fs::read(&full)?))
        } else {
            Ok(None)
        }
    }

    /// Start a `git cat-file --batch` process for reading many blobs.
    pub fn blobs(&self) -> Result<Blobs, GitError> {
        let mut child = git(&self.root)
            .args(["cat-file", "--batch"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child.stdin.take().expect("stdin is piped");
        let stdout = BufReader::new(child.stdout.take().expect("stdout is piped"));
        Ok(Blobs {
            child,
            stdin: Some(stdin),
            stdout,
        })
    }
}

/// A running `git cat-file --batch`. One process serves every blob of a
/// footprint or an index run.
pub struct Blobs {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Blobs {
    /// Read the blob at `path` in `rev`. `None` when the path does not
    /// exist there or is not a file (a submodule, a directory).
    pub fn read(&mut self, rev: &str, path: &str) -> Result<Option<Vec<u8>>, GitError> {
        if path.contains('\n') || rev.contains('\n') {
            return Err(GitError::Path(path.to_string()));
        }
        let stdin = self.stdin.as_mut().expect("open until drop");
        writeln!(stdin, "{rev}:{path}")?;
        stdin.flush()?;

        let mut header = String::new();
        self.stdout.read_line(&mut header)?;
        let header = header.trim_end_matches('\n');
        if header.ends_with(" missing") {
            return Ok(None);
        }
        // "<object id> <type> <size>"
        let mut parts = header.rsplitn(3, ' ');
        let size: usize = parts
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| GitError::Protocol(header.to_string()))?;
        let kind = parts
            .next()
            .ok_or_else(|| GitError::Protocol(header.to_string()))?;
        let mut content = vec![0; size + 1];
        self.stdout.read_exact(&mut content)?;
        content.pop(); // the newline after the object
        Ok((kind == "blob").then_some(content))
    }
}

impl Drop for Blobs {
    fn drop(&mut self) {
        // Closing stdin makes cat-file exit. Wait so no zombie is left.
        drop(self.stdin.take());
        let _ = self.child.wait();
    }
}

fn git(dir: &Path) -> Command {
    let mut command = Command::new("git");
    command.arg("--no-optional-locks").arg("-C").arg(dir);
    command
}

fn run(dir: &Path, args: &[&str]) -> Result<Vec<u8>, GitError> {
    let output = git(dir).args(args).stdin(Stdio::null()).output()?;
    if output.status.success() {
        Ok(output.stdout)
    } else {
        Err(GitError::Failed {
            args: args.join(" "),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        })
    }
}

/// The modes and the status letter of one `git diff --raw` record:
/// `:<old mode> <new mode> <old id> <new id> <status>`.
fn raw_record(record: &[u8]) -> Option<(u32, u32, char)> {
    let text = std::str::from_utf8(record).ok()?.strip_prefix(':')?;
    let mut parts = text.split(' ');
    let mut mode = || u32::from_str_radix(parts.next()?, 8).ok();
    let (old, new) = (mode()?, mode()?);
    Some((old, new, parts.nth(2)?.chars().next()?))
}

fn utf8_path(bytes: &[u8]) -> Result<String, GitError> {
    match std::str::from_utf8(bytes) {
        Ok(path) if !path.contains('\n') => Ok(path.to_string()),
        _ => Err(GitError::Path(String::from_utf8_lossy(bytes).into_owned())),
    }
}
