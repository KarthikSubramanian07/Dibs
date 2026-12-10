//! `dibs hook pre-edit`: the editor hook.
//!
//! Claude Code runs it before every tool call that matches the hook's
//! matcher (PreToolUse), with the call as JSON on standard input:
//!
//! ```json
//! {"hook_event_name": "PreToolUse", "cwd": "/w", "tool_name": "Edit",
//!  "tool_input": {"file_path": "/w/a.c", "old_string": "...", "new_string": "..."}}
//! ```
//!
//! For Edit, MultiEdit and Write it works out the entities the edit would
//! change by applying the edit to the file on disk in memory and taking the
//! footprint of the result (PROTOCOL section 3). A new file, and a notebook,
//! is its whole-file entity. Then it asks simon whether the agent has dibs
//! on all of them (`POST /v1/edits`, which also records the edit).
//!
//! The answer goes back the way Claude Code reads it: nothing and exit 0 to
//! let the call go on, or exit 0 with
//!
//! ```json
//! {"hookSpecificOutput": {"hookEventName": "PreToolUse",
//!   "permissionDecision": "deny", "permissionDecisionReason": "..."}}
//! ```
//!
//! to stop it, with a reason that names the holder, their intent, the lease
//! left, and free entities nearby. The model reads the reason.
//!
//! With `--auto-claim` the hook first calls dibs on the entities itself, so
//! an agent that never runs `dibs call` still holds what it edits, and is
//! stopped only when someone else got there first.
//!
//! When simon cannot be reached, or the agent never joined, the hook lets
//! the edit through and says so on standard error (`--fail-closed` denies
//! instead). A coordinator that is down must not stop the work.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::Context;
use dibs_client::{Claim, Client, Edit};
use dibs_core::{Repo, file_entity_id, footprint_of_files};
use serde_json::{Value, json};

use crate::agent::{self, s};
use crate::cmd::team::denial_lines;

#[derive(clap::Subcommand)]
pub enum Hook {
    /// PreToolUse hook for Edit, Write, MultiEdit and NotebookEdit.
    PreEdit(PreEditArgs),
}

#[derive(clap::Args)]
pub struct PreEditArgs {
    /// Call dibs on free entities on first touch.
    #[arg(long)]
    auto_claim: bool,
    /// Deny the edit when simon cannot be reached.
    #[arg(long)]
    fail_closed: bool,
}

pub fn run(hook: Hook, _json: bool) -> anyhow::Result<ExitCode> {
    let Hook::PreEdit(args) = hook;
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .context("cannot read the tool call on standard input")?;
    let call: Value =
        serde_json::from_str(&input).context("the tool call on standard input is not JSON")?;
    let client = agent::client(agent::SHORT);
    let verdict = decide(&call, &client, &args);
    match verdict {
        Verdict::Allow => Ok(ExitCode::SUCCESS),
        Verdict::Pass(note) => {
            eprintln!("dibs hook: {note}; edit allowed");
            Ok(ExitCode::SUCCESS)
        }
        Verdict::Deny(reason) => {
            let doc = json!({"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }});
            let mut out = std::io::stdout().lock();
            writeln!(out, "{doc}")?;
            Ok(ExitCode::SUCCESS)
        }
    }
}

#[derive(Debug, PartialEq)]
enum Verdict {
    /// Go ahead; nothing to say.
    Allow,
    /// Go ahead, but the hook could not do its job; the note says why.
    Pass(String),
    /// Stop, with the reason the model reads.
    Deny(String),
}

/// What an edit touches.
#[derive(Debug, PartialEq)]
pub struct Touch {
    /// Repository-relative path.
    pub path: String,
    /// Entity ids, in footprint order.
    pub entities: Vec<String>,
    pub added: u64,
    pub removed: u64,
}

fn decide(call: &Value, client: &Client, args: &PreEditArgs) -> Verdict {
    let touch = match touched(call) {
        Ok(Some(touch)) => touch,
        Ok(None) => return Verdict::Allow,
        Err(error) => return Verdict::Pass(format!("{error:#}")),
    };
    if client.config().token.is_none() {
        return Verdict::Pass("not joined (no DIBS_TOKEN), so nothing is checked".into());
    }
    match ask(client, &touch, args.auto_claim) {
        Ok(verdict) => verdict,
        Err(error) if args.fail_closed => Verdict::Deny(format!(
            "dibs could not check this edit ({error:#}). The coordinator may be down; try again in a moment."
        )),
        Err(error) => Verdict::Pass(format!("{error:#}")),
    }
}

fn ask(client: &Client, touch: &Touch, auto_claim: bool) -> anyhow::Result<Verdict> {
    if auto_claim {
        let intent = std::env::var("DIBS_INTENT")
            .ok()
            .filter(|i| !i.trim().is_empty())
            .unwrap_or_else(|| format!("editing {}", touch.path));
        match client.claim(&touch.entities, &intent, false, None)? {
            Ok(Claim::Granted(_)) => {}
            Ok(Claim::Denied(body) | Claim::Queued(body)) => {
                // Record the blocked attempt, so the event log shows it.
                for id in &touch.entities {
                    let _ = client.edit(&touch.path, id, 0, 0);
                }
                return Ok(Verdict::Deny(deny_reason(touch, &body["error"])));
            }
            Err(reply) => return Err(agent::unexpected(&reply)),
        }
    }
    let mut blocked: Vec<Value> = Vec::new();
    for (i, id) in touch.entities.iter().enumerate() {
        // The line counts go with the first entity, so totals add up.
        let (added, removed) = if i == 0 {
            (touch.added, touch.removed)
        } else {
            (0, 0)
        };
        match client.edit(&touch.path, id, added, removed)? {
            Ok(Edit::Allowed) => {}
            Ok(Edit::Blocked(body)) => blocked.push(body["error"].clone()),
            Err(reply) => return Err(agent::unexpected(&reply)),
        }
    }
    if blocked.is_empty() {
        return Ok(Verdict::Allow);
    }
    // Build the same shape as a claim denial: holders and suggestions.
    let mut holders = Vec::new();
    let mut unheld = Vec::new();
    for b in &blocked {
        let id = s(b, "entity").to_string();
        match b.get("holder").filter(|h| !h.is_null()) {
            Some(h) => {
                let mut h = h.clone();
                h["entity"] = json!(id);
                holders.push(h);
            }
            None => unheld.push(id),
        }
    }
    if holders.is_empty() {
        return Ok(Verdict::Deny(format!(
            "You have no dibs on {}. Nobody holds it, so call dibs first: dibs call {} -m \"<what you will change>\", then make the edit again.",
            unheld.join(", "),
            unheld.join(" ")
        )));
    }
    let contested: Vec<String> = holders.iter().map(|h| s(h, "entity").to_string()).collect();
    let suggestions = nearby_free(client, &touch.path, &contested).unwrap_or_default();
    let error = json!({"holders": holders, "suggestions": suggestions});
    Ok(Verdict::Deny(deny_reason(touch, &error)))
}

fn deny_reason(touch: &Touch, error: &Value) -> String {
    let mut reason = format!(
        "Edit stopped by dibs: another agent has dibs on what this edit to {} would change.",
        touch.path
    );
    for line in denial_lines(error) {
        reason.push_str("\n- ");
        reason.push_str(&line);
    }
    reason.push_str(
        "\nDo not wait and do not edit around it. Work on a free entity instead (dibs call <entity> -m \"<intent>\"), or come back when the lease runs out.",
    );
    reason
}

/// Up to five free entities in the same file, coupled ones first.
fn nearby_free(client: &Client, path: &str, contested: &[String]) -> anyhow::Result<Vec<String>> {
    let map = agent::expect_ok(client.map(Some(path))?)?;
    let coupled: HashSet<String> = map["edges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| {
            let (from, to) = (s(e, "from"), s(e, "to"));
            if contested.iter().any(|c| c == from) {
                Some(to.to_string())
            } else if contested.iter().any(|c| c == to) {
                Some(from.to_string())
            } else {
                None
            }
        })
        .collect();
    let mut free: Vec<(bool, String)> = map["entities"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| s(e, "kind") != "file" && e.get("holder").is_none_or(Value::is_null))
        .map(|e| s(e, "id").to_string())
        .filter(|id| !contested.contains(id))
        .map(|id| (!coupled.contains(&id), id))
        .collect();
    free.sort();
    Ok(free.into_iter().take(5).map(|(_, id)| id).collect())
}

/// Work out what a tool call would change. `None` when it is not an edit,
/// is outside any repository, or changes nothing.
pub fn touched(call: &Value) -> anyhow::Result<Option<Touch>> {
    let tool = s(call, "tool_name");
    let input = &call["tool_input"];
    let raw_path = match tool {
        "Edit" | "Write" | "MultiEdit" => s(input, "file_path"),
        "NotebookEdit" => s(input, "notebook_path"),
        _ => return Ok(None),
    };
    if raw_path.is_empty() {
        return Ok(None);
    }
    let cwd = match s(call, "cwd") {
        "" => std::env::current_dir().context("cannot read the current directory")?,
        dir => PathBuf::from(dir),
    };
    let absolute = cwd.join(raw_path);
    let Some((repo_root, rel)) = locate_in_repo(&absolute) else {
        return Ok(None);
    };
    let _ = repo_root;
    let old = std::fs::read(&absolute).ok();
    let whole_file = |added, removed| Touch {
        path: rel.clone(),
        entities: vec![file_entity_id(&rel)],
        added,
        removed,
    };
    if tool == "NotebookEdit" {
        return Ok(Some(whole_file(0, 0)));
    }
    let new: Vec<u8> = match tool {
        "Write" => s(input, "content").as_bytes().to_vec(),
        _ => {
            let Some(old) = &old else { return Ok(None) };
            let Ok(mut text) = String::from_utf8(old.clone()) else {
                return Ok(Some(whole_file(0, 0)));
            };
            let edits: Vec<&Value> = if tool == "Edit" {
                vec![input]
            } else {
                input["edits"]
                    .as_array()
                    .map(|a| a.iter().collect())
                    .unwrap_or_default()
            };
            for edit in edits {
                let (from, to) = (s(edit, "old_string"), s(edit, "new_string"));
                if from.is_empty() || !text.contains(from) {
                    // The tool will fail on its own; nothing to check.
                    return Ok(None);
                }
                text = if edit["replace_all"].as_bool().unwrap_or(false) {
                    text.replace(from, to)
                } else {
                    text.replacen(from, to, 1)
                };
            }
            text.into_bytes()
        }
    };
    let (added, removed) = line_delta(old.as_deref().unwrap_or(b""), &new);
    let Some(old) = old else {
        return Ok(Some(whole_file(added, removed)));
    };
    let entities: Vec<String> = footprint_of_files(&rel, Some(&old), Some(&new))
        .into_iter()
        .map(|e| e.id)
        .collect();
    if entities.is_empty() {
        return Ok(None);
    }
    Ok(Some(Touch {
        path: rel,
        entities,
        added,
        removed,
    }))
}

/// The repository root and the repository-relative path of a file that may
/// not exist yet.
fn locate_in_repo(file: &Path) -> Option<(PathBuf, String)> {
    let mut dir = file.parent()?.to_path_buf();
    while !dir.is_dir() {
        dir = dir.parent()?.to_path_buf();
    }
    let repo = Repo::discover(&dir).ok()?;
    let root = repo.root().canonicalize().ok()?;
    let dir_real = dir.canonicalize().ok()?;
    let rest = file.strip_prefix(&dir).ok()?;
    let rel = dir_real.join(rest);
    let rel = rel.strip_prefix(&root).ok()?;
    let parts: Option<Vec<&str>> = rel.components().map(|c| c.as_os_str().to_str()).collect();
    let rel = parts?.join("/");
    if rel.is_empty() || rel.starts_with(".git/") {
        return None;
    }
    Some((root, rel))
}

/// Lines added and removed, after dropping the common head and tail.
fn line_delta(old: &[u8], new: &[u8]) -> (u64, u64) {
    let a: Vec<&[u8]> = old.split(|b| *b == b'\n').collect();
    let b: Vec<&[u8]> = new.split(|b| *b == b'\n').collect();
    let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let tail = a[head..]
        .iter()
        .rev()
        .zip(b[head..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    (
        (b.len() - head - tail) as u64,
        (a.len() - head - tail) as u64,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_delta_counts_the_middle() {
        assert_eq!(line_delta(b"a\nb\nc\n", b"a\nB\nB2\nc\n"), (2, 1));
        assert_eq!(line_delta(b"a\n", b"a\n"), (0, 0));
        assert_eq!(line_delta(b"", b"x\ny\n"), (2, 0));
    }

    #[test]
    fn other_tools_are_not_edits() {
        let call = json!({"tool_name": "Bash", "tool_input": {"command": "ls"}});
        assert_eq!(touched(&call).unwrap(), None);
    }
}
