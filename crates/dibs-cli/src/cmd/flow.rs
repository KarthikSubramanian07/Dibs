//! `dibs sync` and `dibs land`: moving work between the agent's worktree
//! and the trunk.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, bail};
use dibs_client::{Claim, Land};
use serde_json::{Value, json};

use crate::agent::{self, Style, git, git_status, s};
use crate::cmd::team::REFUSED;
use crate::output;

#[derive(clap::Args)]
pub struct SyncArgs {
    /// Use Git's line merge instead of the entity merge.
    #[arg(long)]
    line_merge: bool,
}

/// The top of the worktree around the current directory.
fn worktree() -> anyhow::Result<PathBuf> {
    let here = std::env::current_dir().context("cannot read the current directory")?;
    let top = git(&here, &["rev-parse", "--show-toplevel"]).context("not in a Git worktree")?;
    Ok(PathBuf::from(top))
}

pub fn sync(args: SyncArgs, json: bool) -> anyhow::Result<ExitCode> {
    let client = agent::client(agent::SHORT);
    let trunk = agent::trunk_commit(&client)?;
    let dir = worktree()?;
    agent::require_commit(&dir, &trunk)?;
    let before = git(&dir, &["rev-parse", "HEAD"])?;
    let (doc, code) = merge_trunk(&dir, &trunk, &before, args.line_merge)?;
    let st = Style::stdout();
    output::emit(json, &doc, |out| {
        let short = &trunk[..trunk.len().min(12)];
        match s(&doc, "status") {
            "up_to_date" => writeln!(out, "{} with trunk {short}", st.green("up to date")),
            "conflict" => {
                writeln!(out, "{} merging trunk {short}", st.red("conflict"))?;
                for f in doc["conflicts"].as_array().into_iter().flatten() {
                    writeln!(out, "  {}", f.as_str().unwrap_or(""))?;
                }
                writeln!(out, "  {}", s(&doc, "next"))
            }
            other => writeln!(
                out,
                "{} trunk {short} ({})",
                st.green("synced to"),
                other.replace('_', " ")
            ),
        }
    })?;
    Ok(code)
}

/// What to do about the conflicts of a sync. A merge that stopped can be
/// finished or aborted. When the merge went through and it was the uncommitted
/// work that did not fit on top, there is nothing to abort. `stash` is the
/// commit that has that work as it was, when known.
fn conflict_advice(dir: &Path, stash: Option<&str>) -> String {
    if merging(dir) {
        return "resolve and git commit, or git merge --abort".to_string();
    }
    let kept = match stash {
        None => "git stash list".to_string(),
        Some(commit) => format!("git stash, as {}", &commit[..commit.len().min(12)]),
    };
    format!(
        "these are your uncommitted changes against the new trunk: resolve and git add them (your version from before is in {kept})"
    )
}

fn merging(dir: &Path) -> bool {
    git(dir, &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).is_ok()
}

/// Bring the worktree at `dir` up to `trunk` with the entity merge, as
/// `dibs sync` does. Returns the sync document: `status` is `up_to_date`,
/// `fast_forward`, `merged` or `conflict`. With a conflict, `next` says what to
/// do, and `stash` is the commit that keeps uncommitted work that did not fit.
pub fn sync_worktree(dir: &Path, trunk: &str) -> anyhow::Result<Value> {
    agent::require_commit(dir, trunk)?;
    let before = git(dir, &["rev-parse", "HEAD"])?;
    Ok(merge_trunk(dir, trunk, &before, false)?.0)
}

/// Merge the trunk commit into the current branch, with the entity merge
/// driver unless `line_merge`. Local changes are stashed and put back.
fn merge_trunk(
    dir: &Path,
    trunk: &str,
    before: &str,
    line_merge: bool,
) -> anyhow::Result<(Value, ExitCode)> {
    let conflict = |after: &str, conflicts: Vec<String>, stash: Option<String>| {
        let next = conflict_advice(dir, stash.as_deref());
        (
            json!({"status": "conflict", "trunk": trunk, "before": before, "after": after, "conflicts": conflicts, "stash": stash, "next": next}),
            ExitCode::from(REFUSED),
        )
    };
    let (is_ancestor, _) = git_status(dir, &["merge-base", "--is-ancestor", trunk, "HEAD"])?;
    if is_ancestor {
        // Left by a sync before this one.
        let conflicts = agent::unmerged(dir)?;
        if !conflicts.is_empty() {
            return Ok(conflict(before, conflicts, None));
        }
        return Ok((
            json!({"status": "up_to_date", "trunk": trunk, "before": before, "after": before, "conflicts": []}),
            ExitCode::SUCCESS,
        ));
    }
    let mut config: Vec<String> = Vec::new();
    let _attributes;
    if !line_merge {
        let exe = std::env::current_exe().context("cannot find the dibs binary")?;
        let exe = exe.to_string_lossy().replace('\'', r"'\''");
        let attributes = tempfile_path("dibs-attributes");
        std::fs::write(&attributes, "* merge=dibs\n")
            .context("cannot write the attributes file")?;
        config.extend([
            "-c".into(),
            "merge.dibs.name=dibs entity merge".into(),
            "-c".into(),
            format!("merge.dibs.driver='{exe}' merge-driver %O %A %B %P"),
            "-c".into(),
            format!("core.attributesFile={}", attributes.display()),
        ]);
        _attributes = TempFile(attributes);
    }
    let message = format!("Sync with trunk {}", &trunk[..trunk.len().min(12)]);
    let mut argv: Vec<&str> = config.iter().map(String::as_str).collect();
    argv.extend(["merge", "--no-edit", "--autostash", "-m", &message, trunk]);
    let (merged, text) = git_status(dir, &argv)?;
    let after = git(dir, &["rev-parse", "HEAD"])?;
    let conflicts = agent::unmerged(dir)?;
    if merged && !conflicts.is_empty() {
        // Git exits 0 when the merge is done but the changes it had stashed
        // do not apply on top of it. It keeps them as the newest stash.
        let stash = git(dir, &["rev-parse", "--verify", "--quiet", "refs/stash"]).ok();
        return Ok(conflict(&after, conflicts, stash));
    }
    if merged {
        let status = if after == trunk {
            "fast_forward"
        } else {
            "merged"
        };
        return Ok((
            json!({"status": status, "trunk": trunk, "before": before, "after": after, "conflicts": []}),
            ExitCode::SUCCESS,
        ));
    }
    if conflicts.is_empty() {
        anyhow::bail!("git merge failed: {text}");
    }
    Ok(conflict(&after, conflicts, None))
}

fn tempfile_path(stem: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("{stem}-{}-{nanos}", std::process::id()))
}

struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[derive(clap::Args)]
pub struct LandArgs {
    /// Commit message for uncommitted work.
    #[arg(short = 'm', long)]
    message: Option<String>,
    /// Keep the claims after landing.
    #[arg(long)]
    keep: bool,
    /// Claim the footprint just before landing and give it back after.
    /// For a coordinator run without claims at work time, so that a gate
    /// that requires claims still checks every landing. Also on when
    /// DIBS_LAND_CLAIM=1.
    #[arg(long)]
    claim: bool,
    /// Do not bring the worktree up to the new trunk after landing.
    #[arg(long)]
    no_sync: bool,
}

pub fn land(args: LandArgs, json: bool) -> anyhow::Result<ExitCode> {
    let client = agent::client(agent::LONG);
    let me = client.agent()?.to_string();
    let dir = worktree()?;
    let committed = commit_if_dirty(&dir, &me, args.message.as_deref())?;
    let commit = git(&dir, &["rev-parse", "HEAD"])?;

    let claim = args.claim || std::env::var("DIBS_LAND_CLAIM").is_ok_and(|v| v == "1");
    let mut claimed: Vec<String> = Vec::new();
    if claim {
        let trunk = agent::trunk_commit(&client)?;
        agent::require_commit(&dir, &trunk)?;
        let base = git(&dir, &["merge-base", "HEAD", &trunk])?;
        let repo = dibs_core::Repo::discover(&dir)?;
        let footprint = dibs_core::footprint_between(&repo, &base, Some(&commit))?;
        let ids: Vec<String> = footprint.entities.iter().map(|e| e.id.clone()).collect();
        if !ids.is_empty() {
            let intent = args.message.clone().unwrap_or_else(|| "landing".into());
            match client.claim(&ids, &intent, true, Some(60_000))? {
                Ok(Claim::Granted(_)) => claimed = ids,
                Ok(Claim::Denied(body) | Claim::Queued(body)) => {
                    let doc = json!({"landed": false, "reason": "claim_at_land_denied", "commit": commit, "response": body});
                    output::emit(json, &doc, |out| {
                        writeln!(
                            out,
                            "not landed: the footprint is held by another agent right now; try again shortly"
                        )
                    })?;
                    return Ok(ExitCode::from(REFUSED));
                }
                Err(reply) => return Err(agent::unexpected(&reply)),
            }
        }
    }

    let outcome = match client.land(&commit, args.keep)? {
        Ok(outcome) => outcome,
        Err(reply) => {
            if !claimed.is_empty() {
                let _ = client.release(&claimed);
            }
            return Err(agent::unexpected(&reply));
        }
    };
    let st = Style::stdout();
    match outcome {
        Land::Landed(body) => {
            // The next change starts from the trunk the landing made, so
            // that claims granted next are not on an old copy.
            let synced = if args.no_sync {
                Value::Null
            } else {
                match s(&body, "trunk") {
                    "" => Value::Null,
                    trunk => sync_worktree(&dir, trunk)
                        .unwrap_or_else(|e| json!({"status": "error", "error": format!("{e:#}")})),
                }
            };
            let doc = json!({"landed": true, "commit": commit, "committed": committed, "response": body, "synced": synced});
            output::emit(json, &doc, |out| {
                write_ticket(out, &st, &body)?;
                match s(&synced, "status") {
                    "" => writeln!(out, "  next: dibs sync before your next change"),
                    "conflict" | "error" => writeln!(
                        out,
                        "  your worktree could not be brought up to the new trunk ({}); run dibs sync",
                        s(&synced, "status")
                    ),
                    _ => writeln!(
                        out,
                        "  your worktree is on the new trunk; start the next change"
                    ),
                }
            })?;
            Ok(ExitCode::SUCCESS)
        }
        Land::Rejected(body) => {
            if !claimed.is_empty() {
                let _ = client.release(&claimed);
            }
            let error = &body["error"];
            let doc = json!({"landed": false, "commit": commit, "committed": committed, "reason": s(error, "reason"), "response": body});
            output::emit(json, &doc, |out| write_rejection(out, &st, error))?;
            Ok(ExitCode::from(REFUSED))
        }
    }
}

/// Commit everything in the worktree if anything changed. Returns whether
/// a commit was made.
fn commit_if_dirty(dir: &Path, agent: &str, message: Option<&str>) -> anyhow::Result<bool> {
    if git(dir, &["status", "--porcelain"])?.is_empty() {
        return Ok(false);
    }
    // `git add -A` would stage conflict markers as if they were code.
    let unmerged = agent::unmerged(dir)?;
    if !unmerged.is_empty() && !merging(dir) {
        bail!(
            "these files have unresolved conflicts; resolve them and `git add` them (after a dibs sync, your version from before is in `git stash list`): {}",
            unmerged.join(", ")
        );
    }
    if !unmerged.is_empty() {
        bail!(
            "a merge is not finished; resolve these files and `git add` them, or run `git merge --abort`: {}",
            unmerged.join(", ")
        );
    }
    git(dir, &["add", "-A"])?;
    let message = message
        .map(str::to_string)
        .unwrap_or_else(|| format!("Change by {agent}"));
    let has_identity = git_status(dir, &["config", "user.email"])?.0;
    let email = format!("user.email={agent}@agents.dibs.invalid");
    let name = format!("user.name={agent}");
    let mut argv: Vec<&str> = Vec::new();
    if !has_identity {
        argv.extend(["-c", &name, "-c", &email]);
    }
    argv.extend(["commit", "--quiet", "--no-verify", "-m", &message]);
    git(dir, &argv)?;
    Ok(true)
}

fn write_ticket(out: &mut dyn Write, st: &Style, body: &Value) -> std::io::Result<()> {
    let r = &body["receipt"];
    let short = |v: &str| v[..v.len().min(12)].to_string();
    writeln!(
        out,
        "{}  receipt #{}  trunk {} -> {}",
        st.green("landed"),
        r["seq"],
        short(s(r, "trunk_before")),
        short(s(r, "trunk_after"))
    )?;
    for e in r["entities"].as_array().into_iter().flatten() {
        writeln!(out, "  {:<5} {}", s(e, "change"), s(e, "id"))?;
    }
    let check = &r["check"];
    let ms = check["duration_ms"].as_i64().unwrap_or(0);
    writeln!(
        out,
        "  check {} passed in {:.1}s",
        st.dim(s(check, "cmd")),
        ms as f64 / 1000.0
    )?;
    let cost = &r["cost"];
    if let Some(micro) = cost["micro_usd"].as_i64().filter(|m| *m > 0) {
        writeln!(out, "  cost ${:.4}", micro as f64 / 1e6)?;
    }
    writeln!(out, "  {}", st.dim(&format!("hash {}", s(r, "hash"))))
}

fn write_rejection(out: &mut dyn Write, st: &Style, error: &Value) -> std::io::Result<()> {
    let reason = s(error, "reason");
    writeln!(
        out,
        "{} {reason}: {}",
        st.red("rejected:"),
        s(error, "message")
    )?;
    let list = |key: &str| -> Vec<String> {
        error[key]
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| match v.as_str() {
                Some(t) => t.to_string(),
                None => {
                    let id = v
                        .get("id")
                        .or_else(|| v.get("entity"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match v
                        .get("holder")
                        .or_else(|| v.get("agent"))
                        .and_then(Value::as_str)
                    {
                        Some(h) if !h.is_empty() => format!("{id} (held by {h})"),
                        _ => id.to_string(),
                    }
                }
            })
            .collect()
    };
    for e in list("entities") {
        writeln!(out, "  {e}")?;
    }
    let hint = match reason {
        "unclaimed" => "call dibs on these entities (dibs call ...) and land again",
        "stale" => {
            "the trunk changed these entities: dibs sync, redo your edit on the new text, land again"
        }
        "merge_conflict" => "dibs sync, resolve, land again",
        "check_failed" => "fix the check failure below and land again",
        _ => "",
    };
    if !hint.is_empty() {
        writeln!(out, "  next: {hint}")?;
    }
    if let Some(tail) = error["log_tail"].as_str().filter(|t| !t.is_empty()) {
        writeln!(out, "{}", st.dim("  --- check log (tail) ---"))?;
        for line in tail
            .lines()
            .rev()
            .take(20)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
        {
            writeln!(out, "  {line}")?;
        }
    }
    Ok(())
}
