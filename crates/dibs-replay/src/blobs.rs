//! Reading blobs by object id through one long-lived `git cat-file --batch`.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use anyhow::{Context, Result, bail};

pub struct BlobReader {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl BlobReader {
    /// `git_dir` is a bare repository, or one whose alternates lend it the
    /// objects (the corpus `work.git`).
    pub fn new(git_dir: &Path) -> Result<BlobReader> {
        let mut child = Command::new("git")
            .arg("--no-optional-locks")
            .arg(format!("--git-dir={}", git_dir.display()))
            .args(["cat-file", "--batch"])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("start git cat-file --batch")?;
        let stdin = child.stdin.take().expect("piped");
        let stdout = BufReader::with_capacity(1 << 20, child.stdout.take().expect("piped"));
        Ok(BlobReader {
            child,
            stdin: Some(stdin),
            stdout,
        })
    }

    /// The content of blob `oid`. `None` when the object is missing or is not
    /// a blob.
    pub fn read(&mut self, oid: &str) -> Result<Option<Vec<u8>>> {
        if oid.contains(char::is_whitespace) {
            bail!("bad object id {oid:?}");
        }
        let stdin = self.stdin.as_mut().expect("open until drop");
        writeln!(stdin, "{oid}")?;
        stdin.flush()?;
        let mut header = String::new();
        if self.stdout.read_line(&mut header)? == 0 {
            bail!("git cat-file exited");
        }
        let header = header.trim_end();
        if header.ends_with(" missing") || header.ends_with(" ambiguous") {
            return Ok(None);
        }
        let mut parts = header.split(' ');
        let (_, kind, size) = (parts.next(), parts.next(), parts.next());
        let size: usize = size
            .and_then(|s| s.parse().ok())
            .with_context(|| format!("bad cat-file header {header:?}"))?;
        let mut content = vec![0; size + 1];
        self.stdout.read_exact(&mut content)?;
        content.pop();
        Ok((kind == Some("blob")).then_some(content))
    }
}

impl Drop for BlobReader {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_blobs_and_reports_missing_ones() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(dir.path())
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{args:?}");
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        git(&["init", "-q", "--bare", "."]);
        std::fs::write(dir.path().join("x"), b"hello\nworld\n").unwrap();
        let oid = git(&["hash-object", "-w", "x"]);
        let mut reader = BlobReader::new(dir.path()).unwrap();
        assert_eq!(reader.read(&oid).unwrap().unwrap(), b"hello\nworld\n");
        assert_eq!(
            reader
                .read("0000000000000000000000000000000000000001")
                .unwrap(),
            None
        );
        assert_eq!(reader.read(&oid).unwrap().unwrap().len(), 12);
    }
}
