//! The four merge engines and how one call to each is run and judged.
//!
//! * `git`: `git merge-file -p --diff-algorithm=histogram ours base theirs`.
//!   Histogram is the algorithm `git merge` (merge-ort) uses for content
//!   merges, so this is the line merge git itself would do.
//! * `mergiraf`: `mergiraf merge base ours theirs -o out -p <path>`, with its
//!   own default settings (including its own time limit, after which it
//!   falls back to a line merge).
//! * `weave`: `weave-driver base ours theirs -o out -l 7 -p <path>`, the
//!   documented git merge driver contract.
//! * `dibs`: `dibs_core::merge_files` in this process.
//!
//! The three external engines are separate processes, so their wall time
//! includes starting a process. The in-process dibs time does not. The
//! report says so next to every time.

use std::fs;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use dibs_core::{MergeOptions, merge_files};
use serde::{Deserialize, Serialize};
use wait_timeout::ChildExt;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Git,
    Mergiraf,
    Weave,
    Dibs,
}

impl Engine {
    pub fn name(self) -> &'static str {
        match self {
            Engine::Git => "git",
            Engine::Mergiraf => "mergiraf",
            Engine::Weave => "weave",
            Engine::Dibs => "dibs",
        }
    }

    pub fn parse(name: &str) -> Result<Engine> {
        Ok(match name {
            "git" => Engine::Git,
            "mergiraf" => Engine::Mergiraf,
            "weave" => Engine::Weave,
            "dibs" => Engine::Dibs,
            other => bail!("unknown engine {other:?}"),
        })
    }

    /// The program this engine runs, if it is an external one.
    pub fn program(self) -> Option<&'static str> {
        match self {
            Engine::Git => Some("git"),
            Engine::Mergiraf => Some("mergiraf"),
            Engine::Weave => Some("weave-driver"),
            Engine::Dibs => None,
        }
    }

    /// The version line of the engine, or `None` when it is not installed.
    pub fn version(self) -> Option<String> {
        let Some(program) = self.program() else {
            return Some(format!("dibs-core {}", dibs_core_version()));
        };
        let out = Command::new(program)
            .arg("--version")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        Some(text.lines().next().unwrap_or("").trim().to_string())
    }
}

fn dibs_core_version() -> &'static str {
    // dibs-core does not export its version, and it is a path dependency of
    // this crate in the same workspace: the dibs commit in the provenance
    // pins it exactly.
    "workspace"
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Clean,
    Conflict,
    Error,
    Timeout,
}

/// One call to one engine.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Call {
    pub status: Status,
    /// Wall time in milliseconds.
    pub ms: f64,
    /// For a clean result with a committed file to compare against: equal
    /// byte for byte.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eq: Option<bool>,
    /// Equal once all whitespace is removed from both.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eq_ws: Option<bool>,
}

/// A scratch directory where one worker writes the three inputs.
pub struct Workspace {
    dir: tempfile::TempDir,
    pub timeout: Duration,
}

impl Workspace {
    pub fn new(timeout: Duration) -> Result<Workspace> {
        Ok(Workspace {
            dir: tempfile::Builder::new().prefix("dibs-replay-").tempdir()?,
            timeout,
        })
    }

    fn file(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    /// Write the inputs of one file merge. Engines then run against them.
    pub fn stage(&self, base: &[u8], ours: &[u8], theirs: &[u8]) -> Result<()> {
        fs::write(self.file("base"), base)?;
        fs::write(self.file("ours"), ours)?;
        fs::write(self.file("theirs"), theirs)?;
        Ok(())
    }

    /// Run one engine on the staged inputs. `result` is the committed file,
    /// when there is one. Returns the call and, for a clean merge, the
    /// merged bytes.
    pub fn run(
        &self,
        engine: Engine,
        path: &str,
        inputs: [&[u8]; 3],
        result: Option<&[u8]>,
    ) -> (Call, Option<Vec<u8>>) {
        let (status, ms, merged) = match engine {
            Engine::Dibs => run_dibs(path, inputs),
            _ => self.run_external(engine, path),
        };
        let (eq, eq_ws) = match (status, &merged, result) {
            (Status::Clean, Some(m), Some(r)) => (Some(m == r), Some(squash(m) == squash(r))),
            _ => (None, None),
        };
        let merged = if status == Status::Clean {
            merged
        } else {
            None
        };
        (
            Call {
                status,
                ms,
                eq,
                eq_ws,
            },
            merged,
        )
    }

    fn run_external(&self, engine: Engine, path: &str) -> (Status, f64, Option<Vec<u8>>) {
        let out = self.file("out");
        let _ = fs::remove_file(&out);
        let mut command = Command::new(engine.program().expect("external"));
        command
            .current_dir(self.dir.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env_remove("WEAVE_AUDIT")
            .env_remove("WEAVE_FINDINGS")
            .env_remove("WEAVE_EVENT")
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        let (base, ours, theirs) = (self.file("base"), self.file("ours"), self.file("theirs"));
        match engine {
            Engine::Git => {
                let Ok(sink) = fs::File::create(&out) else {
                    return (Status::Error, 0.0, None);
                };
                command
                    .args(["merge-file", "-p", "--diff-algorithm=histogram"])
                    .arg(&ours)
                    .arg(&base)
                    .arg(&theirs)
                    .stdout(sink);
            }
            Engine::Mergiraf => {
                command
                    .arg("merge")
                    .arg(&base)
                    .arg(&ours)
                    .arg(&theirs)
                    .arg("-o")
                    .arg(&out)
                    .arg("-p")
                    .arg(path)
                    .stdout(Stdio::null());
            }
            Engine::Weave => {
                command
                    .arg(&base)
                    .arg(&ours)
                    .arg(&theirs)
                    .arg("-o")
                    .arg(&out)
                    .args(["-l", "7", "-p"])
                    .arg(path)
                    .stdout(Stdio::null());
            }
            Engine::Dibs => unreachable!(),
        }
        let start = Instant::now();
        let Ok(mut child) = command.spawn() else {
            return (Status::Error, 0.0, None);
        };
        let waited = child.wait_timeout(self.timeout);
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        let code = match waited {
            Ok(Some(status)) => status.code(),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return (Status::Timeout, ms, None);
            }
            Err(_) => return (Status::Error, ms, None),
        };
        let status = classify(engine, code);
        let merged = if status == Status::Clean {
            fs::read(&out).ok()
        } else {
            None
        };
        // A clean exit without an output file is an error of the engine.
        let status = if status == Status::Clean && merged.is_none() {
            Status::Error
        } else {
            status
        };
        (status, ms, merged)
    }
}

/// Map an exit code to a verdict. `git merge-file` exits with the number of
/// conflicts (capped at 127) and with a negative value, seen as 255, on an
/// error. mergiraf and weave-driver exit with 1 on a conflict.
pub fn classify(engine: Engine, code: Option<i32>) -> Status {
    match (engine, code) {
        (_, Some(0)) => Status::Clean,
        (Engine::Git, Some(1..=127)) => Status::Conflict,
        (Engine::Mergiraf | Engine::Weave, Some(1)) => Status::Conflict,
        _ => Status::Error,
    }
}

fn run_dibs(path: &str, [base, ours, theirs]: [&[u8]; 3]) -> (Status, f64, Option<Vec<u8>>) {
    let options = MergeOptions::default();
    let start = Instant::now();
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        merge_files(path, base, ours, theirs, &options)
    }));
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    match outcome {
        Ok(o) if o.clean => (Status::Clean, ms, Some(o.merged)),
        Ok(_) => (Status::Conflict, ms, None),
        Err(_) => (Status::Error, ms, None),
    }
}

/// The bytes without any ASCII whitespace, for the whitespace-blind
/// comparison.
pub fn squash(bytes: &[u8]) -> Vec<u8> {
    bytes
        .iter()
        .copied()
        .filter(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &[u8] = b"int a(void)\n{\n\treturn 1;\n}\n\nint b(void)\n{\n\treturn 2;\n}\n";
    const OURS: &[u8] = b"int a(void)\n{\n\treturn 10;\n}\n\nint b(void)\n{\n\treturn 2;\n}\n";
    const THEIRS: &[u8] = b"int a(void)\n{\n\treturn 1;\n}\n\nint b(void)\n{\n\treturn 20;\n}\n";
    const BOTH: &[u8] = b"int a(void)\n{\n\treturn 10;\n}\n\nint b(void)\n{\n\treturn 20;\n}\n";
    const CLASH: &[u8] = b"int a(void)\n{\n\treturn 11;\n}\n\nint b(void)\n{\n\treturn 2;\n}\n";

    #[test]
    fn exit_codes() {
        assert_eq!(classify(Engine::Git, Some(0)), Status::Clean);
        assert_eq!(classify(Engine::Git, Some(3)), Status::Conflict);
        assert_eq!(classify(Engine::Git, Some(255)), Status::Error);
        assert_eq!(classify(Engine::Weave, Some(1)), Status::Conflict);
        assert_eq!(classify(Engine::Mergiraf, Some(2)), Status::Error);
        assert_eq!(classify(Engine::Mergiraf, None), Status::Error);
    }

    #[test]
    fn squash_ignores_whitespace_only() {
        assert_eq!(squash(b"a b\n\tc\r\n"), b"abc");
        assert_ne!(squash(b"ab"), squash(b"ba"));
    }

    #[test]
    fn dibs_merges_and_compares() {
        let ws = Workspace::new(Duration::from_secs(10)).unwrap();
        let (call, merged) = ws.run(Engine::Dibs, "x.c", [BASE, OURS, THEIRS], Some(BOTH));
        assert_eq!(call.status, Status::Clean);
        assert_eq!(call.eq, Some(true));
        assert_eq!(merged.as_deref(), Some(BOTH));
        let (call, merged) = ws.run(Engine::Dibs, "x.c", [BASE, OURS, CLASH], Some(BOTH));
        assert_eq!(call.status, Status::Conflict);
        assert_eq!((call.eq, merged), (None, None));
    }

    #[test]
    fn git_merge_file_runs() {
        let ws = Workspace::new(Duration::from_secs(10)).unwrap();
        ws.stage(BASE, OURS, THEIRS).unwrap();
        let (call, _) = ws.run(Engine::Git, "x.c", [BASE, OURS, THEIRS], Some(BOTH));
        assert_eq!(call.status, Status::Clean);
        assert_eq!(call.eq, Some(true));
        ws.stage(BASE, OURS, CLASH).unwrap();
        let (call, _) = ws.run(Engine::Git, "x.c", [BASE, OURS, CLASH], None);
        assert_eq!(call.status, Status::Conflict);
    }

    #[test]
    fn whitespace_blind_equality() {
        let ws = Workspace::new(Duration::from_secs(10)).unwrap();
        let spaced = b"int a(void)\n{\n  return 10;\n}\n\nint b(void)\n{\n  return 20;\n}\n";
        let (call, _) = ws.run(Engine::Dibs, "x.c", [BASE, OURS, THEIRS], Some(spaced));
        assert_eq!((call.eq, call.eq_ws), (Some(false), Some(true)));
    }
}
