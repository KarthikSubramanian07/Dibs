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
//!
//! `dibs hook post-command` covers what pre-edit cannot see: files changed
//! by a shell command (a `sed -i`, a script that rewrites a file). Claude
//! Code runs it after the command (PostToolUse, matcher `Bash`). It takes
//! the footprint of everything the worktree changed since it last met the
//! trunk (the merge-base with simon's trunk), committed or not, and checks
//! it like an edit: with `--auto-claim` it claims what is free, and when
//! the command changed something another agent holds it answers
//!
//! ```json
//! {"decision": "block", "reason": "...",
//!  "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "..."}}
//! ```
//!
//! which Claude Code shows the model. The change has already happened, so
//! the reason asks for it to be undone. It keeps saying so after every
//! command until it is.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::Context;
use dibs_client::{Claim, Client, Edit};
use dibs_core::{Repo, file_entity_id, footprint_of_files};
use serde_json::{Value, json};

use crate::agent::{self, s};
use crate::cmd::team::{denial_lines, next_steps};

#[derive(clap::Subcommand)]
pub enum Hook {
    /// PreToolUse hook for Edit, Write, MultiEdit and NotebookEdit.
    PreEdit(PreEditArgs),
    /// PostToolUse hook for Bash: checks files a command changed.
    PostCommand(PreEditArgs),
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
    let (post, args) = match hook {
        Hook::PreEdit(args) => (false, args),
        Hook::PostCommand(args) => (true, args),
    };
    let mut input = String::new();
    std::io::stdin()
        .read_to_string(&mut input)
        .context("cannot read the tool call on standard input")?;
    let call: Value =
        serde_json::from_str(&input).context("the tool call on standard input is not JSON")?;
    let client = agent::client(agent::SHORT);
    if post {
        return post_command(&call, &client, &args);
    }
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
    /// The top of the worktree the file is in.
    pub root: PathBuf,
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
        return Ok(stale_verdict(client, touch)?.unwrap_or(Verdict::Allow));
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
        "Edit stopped by dibs: another agent has dibs on what this edit to {} would change. The edit was not made.",
        touch.path
    );
    for line in denial_lines(error) {
        reason.push_str("\n- ");
        reason.push_str(&line);
    }
    for line in next_steps(error, &touch.entities, "") {
        reason.push('\n');
        reason.push_str(&line);
    }
    reason.push_str(
        "\nDo not edit around it (for example from the shell): that change would be asked back.",
    );
    reason
}

/// The answer for an edit the agent may make but on an old copy: when the
/// trunk changed one of the touched entities after the worktree last met
/// it. None when every touched entity is current.
fn stale_verdict(client: &Client, touch: &Touch) -> anyhow::Result<Option<Verdict>> {
    let trunk = agent::trunk_commit(client)?;
    if agent::require_commit(&touch.root, &trunk).is_err() {
        return Ok(None);
    }
    let stale = agent::stale_entities(&touch.root, &trunk, &touch.entities)?;
    if stale.is_empty() {
        return Ok(None);
    }
    Ok(Some(Verdict::Deny(format!(
        "Edit stopped by dibs: you have dibs on {list}, but your copy is older than the trunk: another agent landed a change to it after your worktree last met the trunk. The edit was not made. Run dibs sync now (it brings the trunk into your worktree and keeps your own changes), read {path} again, and make the edit on the new text.",
        list = stale.join(", "),
        path = touch.path
    ))))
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

fn post_command(call: &Value, client: &Client, args: &PreEditArgs) -> anyhow::Result<ExitCode> {
    let verdict = match check_worktree(call, client, args.auto_claim) {
        Ok(verdict) => verdict,
        Err(error) if args.fail_closed => Verdict::Deny(format!(
            "dibs could not check what this command changed ({error:#}). The coordinator may be down."
        )),
        Err(error) => Verdict::Pass(format!("{error:#}")),
    };
    match verdict {
        Verdict::Allow => {}
        Verdict::Pass(note) => eprintln!("dibs hook: {note}; nothing checked"),
        Verdict::Deny(reason) => {
            let doc = json!({
                "decision": "block",
                "reason": reason,
                "hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": reason},
            });
            writeln!(std::io::stdout().lock(), "{doc}")?;
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// The files of the worktree that differ from where it last met the trunk,
/// committed or not, each with the entities it changes.
pub fn worktree_touches(root: &Path, base: &str) -> anyhow::Result<Vec<Touch>> {
    let mut paths: Vec<String> =
        agent::git(root, &["diff", "--name-only", "--no-renames", base, "--"])?
            .lines()
            .map(str::to_string)
            .collect();
    paths.extend(
        agent::git(root, &["ls-files", "--others", "--exclude-standard"])?
            .lines()
            .map(str::to_string),
    );
    paths.sort();
    paths.dedup();
    let mut touches = Vec::new();
    for rel in paths {
        let old = std::process::Command::new("git")
            .current_dir(root)
            .args(["show", &format!("{base}:{rel}")])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| o.stdout);
        let new = std::fs::read(root.join(&rel)).ok();
        if old == new {
            continue;
        }
        let (added, removed) =
            line_delta(old.as_deref().unwrap_or(b""), new.as_deref().unwrap_or(b""));
        let entities: Vec<String> = match (&old, &new) {
            (Some(o), Some(n)) => footprint_of_files(&rel, Some(o), Some(n))
                .into_iter()
                .map(|e| e.id)
                .collect(),
            _ => vec![file_entity_id(&rel)],
        };
        if !entities.is_empty() {
            touches.push(Touch {
                root: root.to_path_buf(),
                path: rel,
                entities,
                added,
                removed,
            });
        }
    }
    Ok(touches)
}

/// What post-command remembers between commands, in the worktree's own Git
/// directory: so each changed entity is claimed and recorded once, and an
/// unchanged worktree gets the last answer again without asking simon.
#[derive(Default, serde::Serialize, serde::Deserialize)]
struct PostState {
    /// Where the worktree last met the trunk. A new base (after a sync or a
    /// landing, which gives claims back) starts the state over.
    base: String,
    /// Hash of every changed file's content, as last checked.
    fingerprint: String,
    /// The last answer, when it was to undo something.
    reason: Option<String>,
    /// Entities claimed by this hook and granted.
    claimed: Vec<String>,
    /// Entity and file content already recorded as an edit.
    recorded: Vec<String>,
}

fn state_path(root: &Path) -> Option<PathBuf> {
    let dir = agent::git(root, &["rev-parse", "--absolute-git-dir"]).ok()?;
    Some(PathBuf::from(dir.trim()).join("dibs-post-command.json"))
}

fn content_hash(root: &Path, rel: &str) -> String {
    let bytes = std::fs::read(root.join(rel)).unwrap_or_default();
    dibs_core::hash::b3(&bytes)
}

fn check_worktree(call: &Value, client: &Client, auto_claim: bool) -> anyhow::Result<Verdict> {
    let cwd = match s(call, "cwd") {
        "" => std::env::current_dir().context("cannot read the current directory")?,
        dir => PathBuf::from(dir),
    };
    let Ok(repo) = Repo::discover(&cwd) else {
        return Ok(Verdict::Allow);
    };
    let root = repo.root().to_path_buf();
    if client.config().token.is_none() {
        return Ok(Verdict::Pass(
            "not joined (no DIBS_TOKEN), so nothing is checked".into(),
        ));
    }
    let trunk = agent::trunk_commit(client)?;
    let base = agent::git(&root, &["merge-base", "HEAD", &trunk]).unwrap_or_else(|_| "HEAD".into());
    let touches = worktree_touches(&root, &base)?;
    let state_file = state_path(&root);
    let mut state: PostState = state_file
        .as_ref()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if state.base != base {
        state = PostState {
            base: base.clone(),
            ..PostState::default()
        };
    }
    let hashes: Vec<(String, String)> = touches
        .iter()
        .map(|t| (t.path.clone(), content_hash(&root, &t.path)))
        .collect();
    let fingerprint = hashes
        .iter()
        .map(|(p, h)| format!("{p}={h}"))
        .collect::<Vec<_>>()
        .join(";");
    if fingerprint == state.fingerprint {
        return Ok(state.reason.clone().map_or(Verdict::Allow, Verdict::Deny));
    }
    let verdict = judge(client, &touches, &hashes, &mut state, auto_claim)?;
    state.fingerprint = fingerprint;
    state.reason = match &verdict {
        Verdict::Deny(r) => Some(r.clone()),
        _ => None,
    };
    if let Some(path) = state_file {
        let _ = std::fs::write(path, serde_json::to_vec(&state)?);
    }
    Ok(verdict)
}

fn judge(
    client: &Client,
    touches: &[Touch],
    hashes: &[(String, String)],
    state: &mut PostState,
    auto_claim: bool,
) -> anyhow::Result<Verdict> {
    if touches.is_empty() {
        return Ok(Verdict::Allow);
    }
    let all: Vec<String> = touches.iter().flat_map(|t| t.entities.clone()).collect();
    let paths: Vec<&str> = touches.iter().map(|t| t.path.as_str()).collect();
    let mut contested: Vec<Value> = Vec::new();
    let mut suggestions: Vec<Value> = Vec::new();
    let mut taken: HashSet<String> = HashSet::new();
    if auto_claim {
        let intent = std::env::var("DIBS_INTENT")
            .ok()
            .filter(|i| !i.trim().is_empty())
            .unwrap_or_else(|| format!("editing {}", paths.join(", ")));
        let wanted: Vec<String> = all
            .iter()
            .filter(|e| !state.claimed.contains(e))
            .cloned()
            .collect();
        if !wanted.is_empty() {
            match client.claim(&wanted, &intent, false, None)? {
                Ok(Claim::Granted(_)) => state.claimed.extend(wanted),
                Ok(Claim::Denied(body) | Claim::Queued(body)) => {
                    contested = body["error"]["holders"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    suggestions = body["error"]["suggestions"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    // Held by someone else, directly or through a claim that
                    // covers it. The rest is free: claim that.
                    taken = contested
                        .iter()
                        .flat_map(|h| [s(h, "entity").to_string(), s(h, "via").to_string()])
                        .collect();
                    let free: Vec<String> = wanted
                        .iter()
                        .filter(|e| !taken.contains(*e))
                        .cloned()
                        .collect();
                    if !free.is_empty()
                        && matches!(
                            client.claim(&free, &intent, false, None)?,
                            Ok(Claim::Granted(_))
                        )
                    {
                        state.claimed.extend(free);
                    }
                }
                Err(reply) => return Err(agent::unexpected(&reply)),
            }
        }
    }
    // Record each changed entity once per content of its file. The answer
    // also says what is held by someone else (without auto-claim) or by
    // nobody.
    let mut unheld = Vec::new();
    for (t, (_, hash)) in touches.iter().zip(hashes) {
        for id in &t.entities {
            let key = format!("{id}@{hash}");
            if state.recorded.contains(&key) && !taken.contains(id) {
                continue;
            }
            match client.edit(&t.path, id, 0, 0)? {
                Ok(Edit::Allowed) => state.recorded.push(key),
                Ok(Edit::Blocked(body)) => {
                    match body["error"].get("holder").filter(|h| !h.is_null()) {
                        Some(h) if !auto_claim => {
                            let mut h = h.clone();
                            h["entity"] = json!(id);
                            contested.push(h);
                        }
                        Some(_) => {}
                        None => unheld.push(id.clone()),
                    }
                }
                Err(reply) => return Err(agent::unexpected(&reply)),
            }
        }
    }
    if contested.is_empty() && unheld.is_empty() {
        // Everything changed is held by this agent. It may still be an old
        // copy: the trunk changed it after the worktree last met the trunk.
        let trunk = agent::trunk_commit(client)?;
        let Some(root) = touches.first().map(|t| t.root.clone()) else {
            return Ok(Verdict::Allow);
        };
        if agent::require_commit(&root, &trunk).is_err() {
            return Ok(Verdict::Allow);
        }
        let stale = agent::stale_entities(&root, &trunk, &all)?;
        if stale.is_empty() {
            return Ok(Verdict::Allow);
        }
        return Ok(Verdict::Deny(format!(
            "dibs: you changed {} on an old copy: another agent landed a change to it after your worktree last met the trunk. Run dibs sync now: it merges the trunk's version into yours. If it reports a conflict, resolve it inside that function, check again, then land.",
            stale.join(", ")
        )));
    }
    let mut reason = String::new();
    if !contested.is_empty() {
        let error = json!({"holders": contested, "suggestions": suggestions});
        reason.push_str(&format!(
            "dibs: your changes in {} touch code another agent has dibs on, so they cannot land as they are.",
            paths.join(", ")
        ));
        for line in denial_lines(&error) {
            if line.starts_with("no free entities") {
                continue;
            }
            reason.push_str("\n- ");
            reason.push_str(&line);
        }
        let held: Vec<String> = contested
            .iter()
            .flat_map(|h| [s(h, "entity").to_string(), s(h, "via").to_string()])
            .filter(|id| all.contains(id))
            .collect();
        let wait_for = if held.is_empty() { all.clone() } else { held };
        reason.push_str(&format!(
            "\nNext, pick one:\n  keep your change and wait for it: dibs call {} -m \"<what you changed>\" --wait {}   (granted when the holder lands or its lease runs out; then run dibs sync, which merges their change with yours, check, and land)",
            wait_for.join(" "),
            crate::cmd::team::SUGGESTED_WAIT_S
        ));
        let free: Vec<&str> = suggestions.iter().filter_map(Value::as_str).collect();
        match free.first() {
            Some(first) => reason.push_str(&format!(
                "\n  or undo your change to those functions (git diff shows it; git checkout -p restores it) and take a free one: dibs call {first} -m \"<intent>\"   (free nearby, best first: {})",
                free.join(", ")
            )),
            None => reason.push_str(
                "\n  or undo your change to those functions (git diff shows it; git checkout -p restores it) and work on something free (dibs map shows what is held).",
            ),
        }
        reason.push_str(
            "\nUntil you hold them or undo the change, this note repeats after each command.",
        );
    }
    if !unheld.is_empty() {
        if !reason.is_empty() {
            reason.push('\n');
        }
        reason.push_str(&format!(
            "dibs: you changed {} without dibs on it. Call dibs on it now: dibs call {} -m \"<what you changed>\"",
            unheld.join(", "),
            unheld.join(" ")
        ));
    }
    Ok(Verdict::Deny(reason))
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
    let old = std::fs::read(&absolute).ok();
    let whole_file = |added, removed| Touch {
        root: repo_root.clone(),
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
        root: repo_root,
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
