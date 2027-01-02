//! What the agent commands share: the client, colors, entity names, Git.

use std::io::IsTerminal;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use anyhow::{Context, bail};
use dibs_client::{Client, Config, Reply};
use serde_json::Value;

/// How long an ordinary request may take.
pub const SHORT: Duration = Duration::from_secs(30);
/// How long a landing may take: it waits for its turn and for the check.
pub const LONG: Duration = Duration::from_secs(30 * 60);

/// A client configured from `DIBS_URL`, `DIBS_AGENT` and `DIBS_TOKEN`.
pub fn client(timeout: Duration) -> Client {
    Client::new(Config::from_env(), timeout)
}

/// Turn a reply that is not one of the expected outcomes into an error.
pub fn unexpected(reply: &Reply) -> anyhow::Error {
    anyhow::anyhow!("simon: {}", reply.describe_error())
}

/// Turn a non-2xx reply into an error, pass a 2xx body through.
pub fn expect_ok(reply: Reply) -> anyhow::Result<Value> {
    if reply.ok() {
        Ok(reply.body)
    } else {
        Err(unexpected(&reply))
    }
}

/// ANSI styling for standard output, off when it is not a terminal or
/// `NO_COLOR` is set.
pub struct Style {
    on: bool,
}

impl Style {
    pub fn stdout() -> Style {
        Style {
            on: std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none(),
        }
    }

    fn paint(&self, code: &str, text: &str) -> String {
        if self.on {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.to_string()
        }
    }

    pub fn bold(&self, t: &str) -> String {
        self.paint("1", t)
    }
    pub fn dim(&self, t: &str) -> String {
        self.paint("2", t)
    }
    pub fn green(&self, t: &str) -> String {
        self.paint("32", t)
    }
    pub fn red(&self, t: &str) -> String {
        self.paint("31", t)
    }
    pub fn yellow(&self, t: &str) -> String {
        self.paint("33", t)
    }
}

/// `"2m05s left"` for an RFC 3339 expiry, or `""` if it cannot be read.
pub fn lease_left(expires: Option<&Value>) -> String {
    expires
        .and_then(Value::as_str)
        .and_then(dibs_client::time::ms_left)
        .map(|ms| format!("{} left", dibs_client::time::human(ms)))
        .unwrap_or_default()
}

/// A string member, or `""`.
pub fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Resolve entity arguments to full ids. A full id (`path#kind:name`) is
/// taken as it is, so that a new entity can be claimed by the id it will
/// have. A short form `name` or `path:name` is looked up in the map and
/// must match exactly one entity.
pub fn resolve_entities(client: &Client, args: &[String]) -> anyhow::Result<Vec<String>> {
    args.iter()
        .map(|arg| {
            if dibs_core::split_entity_id(arg).is_some() {
                return Ok(arg.clone());
            }
            // Ask simon for the entities with this name only: the whole map
            // of a large repository is tens of megabytes.
            let name = match arg.rsplit_once(':') {
                Some((p, n)) if !p.is_empty() => n,
                _ => arg.as_str(),
            };
            let map = expect_ok(client.map_query(&dibs_client::MapQuery {
                name: Some(name),
                ..Default::default()
            })?)?;
            let entities = map
                .get("entities")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            resolve_one(&entities, arg)
        })
        .collect()
}

fn resolve_one(entities: &[Value], arg: &str) -> anyhow::Result<String> {
    if dibs_core::split_entity_id(arg).is_some() {
        return Ok(arg.to_string());
    }
    let (path, name) = match arg.rsplit_once(':') {
        Some((p, n)) if !p.is_empty() => (Some(p), n),
        _ => (None, arg),
    };
    let matches: Vec<&str> = entities
        .iter()
        .filter(|e| {
            let ename = s(e, "name");
            let epath = s(e, "path");
            let name_ok =
                ename == name || ename.rsplit_once('.').is_some_and(|(_, last)| last == name);
            let path_ok = path.is_none_or(|p| epath == p || epath.ends_with(&format!("/{p}")));
            s(e, "kind") != "file" && name_ok && path_ok
        })
        .map(|e| s(e, "id"))
        .collect();
    match matches.as_slice() {
        [one] => Ok(one.to_string()),
        [] => bail!(
            "no entity named {arg} on the trunk; give the full id (path#kind:name) to claim one that does not exist yet"
        ),
        many => bail!(
            "{arg} is ambiguous, it could be any of: {}",
            many.join(", ")
        ),
    }
}

/// Run Git in `dir` and return its standard output, trimmed.
pub fn git(dir: &Path, args: &[&str]) -> anyhow::Result<String> {
    let out = git_output(dir, args)?;
    Ok(String::from_utf8_lossy(&out).trim().to_string())
}

fn git_output(dir: &Path, args: &[&str]) -> anyhow::Result<Vec<u8>> {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .context("cannot run git")?;
    if !out.status.success() {
        bail!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(out.stdout)
}

/// Run a Git command that lists paths and return them. `args` must ask for
/// `-z`: without it Git quotes every name that is not plain ASCII.
pub fn git_paths(dir: &Path, args: &[&str]) -> anyhow::Result<Vec<String>> {
    let out = git_output(dir, args)?;
    Ok(out
        .split(|b| *b == 0)
        .filter(|path| !path.is_empty())
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .collect())
}

/// The files a merge left with unresolved conflicts.
pub fn unmerged(dir: &Path) -> anyhow::Result<Vec<String>> {
    git_paths(dir, &["diff", "--name-only", "-z", "--diff-filter=U"])
}

/// Run Git and report only whether it succeeded, with its output.
pub fn git_status(dir: &Path, args: &[&str]) -> anyhow::Result<(bool, String)> {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .context("cannot run git")?;
    let mut text = String::from_utf8_lossy(&out.stdout).to_string();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Ok((out.status.success(), text.trim().to_string()))
}

/// The trunk commit as simon sees it right now.
pub fn trunk_commit(client: &Client) -> anyhow::Result<String> {
    let health = expect_ok(client.health()?)?;
    let trunk = s(&health, "trunk");
    if trunk.is_empty() {
        bail!("simon did not say which commit the trunk is at");
    }
    Ok(trunk.to_string())
}

/// The entities among `ids` that the trunk changed after this worktree
/// last met it: their text at the merge base of `HEAD` and the trunk
/// differs from their text on the trunk. Editing such an entity edits an
/// old copy (PROTOCOL section 4): the worktree must be synced first.
pub fn stale_entities(dir: &Path, trunk: &str, ids: &[String]) -> anyhow::Result<Vec<String>> {
    let base = git(dir, &["merge-base", "HEAD", trunk])?;
    if base == trunk {
        return Ok(Vec::new());
    }
    let mut stale = Vec::new();
    let mut changed_in: std::collections::HashMap<String, Vec<String>> = Default::default();
    for id in ids {
        let path = match dibs_core::split_entity_id(id) {
            Some((p, _, _)) => p.to_string(),
            None => continue,
        };
        if !changed_in.contains_key(&path) {
            let old = show(dir, &base, &path);
            let new = show(dir, trunk, &path);
            let changed: Vec<String> = if old == new {
                Vec::new()
            } else {
                let mut c: Vec<String> =
                    dibs_core::footprint_of_files(&path, old.as_deref(), new.as_deref())
                        .into_iter()
                        .map(|e| e.id)
                        .collect();
                // Any change in the file makes a claim on the whole file stale.
                c.push(dibs_core::file_entity_id(&path));
                c
            };
            changed_in.insert(path.clone(), changed);
        }
        if changed_in[&path].contains(id) {
            stale.push(id.clone());
        }
    }
    Ok(stale)
}

/// A file at a revision, or None when it does not exist there.
fn show(dir: &Path, rev: &str, path: &str) -> Option<Vec<u8>> {
    Command::new("git")
        .current_dir(dir)
        .args(["show", &format!("{rev}:{path}")])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| o.stdout)
}

/// The top of the Git worktree that contains `dir`.
pub fn worktree_root(dir: &Path) -> anyhow::Result<std::path::PathBuf> {
    let top = git(dir, &["rev-parse", "--show-toplevel"]).context("not in a Git worktree")?;
    Ok(std::path::PathBuf::from(top))
}

/// Make sure a commit is present in the local repository.
pub fn require_commit(dir: &Path, commit: &str) -> anyhow::Result<()> {
    let (ok, _) = git_status(dir, &["cat-file", "-e", &format!("{commit}^{{commit}}")])?;
    if !ok {
        bail!(
            "the trunk commit {commit} is not in this repository; fetch it from the repository simon coordinates first"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entities() -> Vec<Value> {
        vec![
            json!({"id": "a.c#file:*", "path": "a.c", "kind": "file", "name": "*"}),
            json!({"id": "x/a.c#fn:f", "path": "x/a.c", "kind": "fn", "name": "f"}),
            json!({"id": "y/a.c#fn:f", "path": "y/a.c", "kind": "fn", "name": "f"}),
            json!({"id": "x/a.c#fn:g", "path": "x/a.c", "kind": "fn", "name": "g"}),
            json!({"id": "p.py#method:P.run", "path": "p.py", "kind": "method", "name": "P.run"}),
            json!({"id": "p.js#method:A.#p", "path": "p.js", "kind": "method", "name": "A.#p"}),
        ]
    }

    #[test]
    fn short_forms_resolve() {
        let e = entities();
        assert_eq!(resolve_one(&e, "g").unwrap(), "x/a.c#fn:g");
        assert_eq!(resolve_one(&e, "x/a.c:f").unwrap(), "x/a.c#fn:f");
        assert_eq!(resolve_one(&e, "a.c:g").unwrap(), "x/a.c#fn:g");
        assert_eq!(resolve_one(&e, "run").unwrap(), "p.py#method:P.run");
        assert_eq!(resolve_one(&e, "new.c#fn:h").unwrap(), "new.c#fn:h");
        for private in ["#p", "A.#p", "p.js:A.#p", "p.js#method:A.#p"] {
            assert_eq!(resolve_one(&e, private).unwrap(), "p.js#method:A.#p");
        }
        assert!(
            resolve_one(&e, "f")
                .unwrap_err()
                .to_string()
                .contains("ambiguous")
        );
        assert!(
            resolve_one(&e, "nope")
                .unwrap_err()
                .to_string()
                .contains("no entity")
        );
    }
}
