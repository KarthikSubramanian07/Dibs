//! `dibs join`, `leave`, `map`, `call`, `release`, `who`: talking to simon
//! about who holds what.

use std::io::Write;
use std::process::ExitCode;
use std::time::{Duration, Instant};

use anyhow::bail;
use dibs_client::Claim;
use serde_json::{Value, json};

use crate::agent::{self, Style, expect_ok, lease_left, s};
use crate::output;

/// Exit code for "the answer is no": a denied claim, a rejected landing.
pub const REFUSED: u8 = 1;

#[derive(clap::Args)]
pub struct JoinArgs {
    /// The agent name. Empty lets simon pick `agent-N`.
    #[arg(default_value = "")]
    name: String,
    /// The model the agent runs, for the map and the receipts.
    #[arg(long, default_value = "")]
    model: String,
}

pub fn join(args: JoinArgs, json: bool) -> anyhow::Result<ExitCode> {
    let client = agent::client(agent::SHORT);
    let joined = match client.join(&args.name, &args.model)? {
        Ok(joined) => joined,
        Err(reply) => return Err(agent::unexpected(&reply)),
    };
    let url = client.config().url.clone();
    let doc =
        json!({"agent": joined.agent, "token": joined.token, "color": joined.color, "url": url});
    output::emit(json, &doc, |out| {
        writeln!(out, "export DIBS_URL={}", shell_quote(&url))?;
        writeln!(out, "export DIBS_AGENT={}", shell_quote(&joined.agent))?;
        writeln!(out, "export DIBS_TOKEN={}", shell_quote(&joined.token))
    })?;
    Ok(ExitCode::SUCCESS)
}

fn shell_quote(text: &str) -> String {
    if !text.is_empty()
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:/@%+=".contains(&b))
    {
        text.to_string()
    } else {
        format!("'{}'", text.replace('\'', r"'\''"))
    }
}

#[derive(clap::Args)]
pub struct LeaveArgs {}

pub fn leave(_: LeaveArgs, json: bool) -> anyhow::Result<ExitCode> {
    let client = agent::client(agent::SHORT);
    let body = expect_ok(client.leave()?)?;
    output::emit(json, &body, |out| {
        let n = body
            .get("released")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        writeln!(out, "{} left; {n} claims released", s(&body, "left"))
    })?;
    Ok(ExitCode::SUCCESS)
}

#[derive(clap::Args)]
pub struct MapArgs {
    /// Only entities under this path prefix.
    path: Option<String>,
    /// List every entity, not only the held ones.
    #[arg(long)]
    all: bool,
}

pub fn map(args: MapArgs, json: bool) -> anyhow::Result<ExitCode> {
    let client = agent::client(agent::SHORT);
    // Without --all only the held entities are needed; on a large
    // repository the whole map is tens of megabytes.
    let map = expect_ok(client.map_query(&dibs_client::MapQuery {
        path: args.path.as_deref(),
        name: None,
        held: !args.all,
    })?)?;
    let st = Style::stdout();
    output::emit(json, &map, |out| {
        let trunk = s(&map, "trunk");
        let entities = map
            .get("entities")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let holders = map
            .get("holders")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        writeln!(
            out,
            "{} {} at {}, {} held",
            st.bold("trunk"),
            s(&map, "branch"),
            &trunk[..trunk.len().min(12)],
            holders.len()
        )?;
        let me = agent::client(agent::SHORT)
            .config()
            .agent
            .clone()
            .unwrap_or_default();
        for claim in &holders {
            let who = s(claim, "agent");
            let who = if who == me {
                st.green(&format!("{who} (you)"))
            } else {
                st.yellow(who)
            };
            writeln!(
                out,
                "  {}  {}  {}  {}",
                s(claim, "entity"),
                who,
                st.dim(&format!("\"{}\"", s(claim, "intent"))),
                st.dim(&lease_left(claim.get("expires")))
            )?;
        }
        if args.all {
            for e in &entities {
                let held = e.get("holder").filter(|h| !h.is_null());
                let mark = match held {
                    Some(h) => st.yellow(s(h, "agent")),
                    None => st.dim("free"),
                };
                writeln!(
                    out,
                    "  {}  {}-{}  {mark}",
                    s(e, "id"),
                    e["start_line"],
                    e["end_line"]
                )?;
            }
        }
        Ok(())
    })?;
    Ok(ExitCode::SUCCESS)
}

#[derive(clap::Args)]
pub struct CallArgs {
    /// Entities: full ids, or `name` / `path:name` when unambiguous.
    #[arg(required = true)]
    entities: Vec<String>,
    /// What you are going to do with them. Other agents see this.
    #[arg(short = 'm', long = "intent", required = true)]
    intent: String,
    /// If someone else has dibs, get in line and wait up to SECONDS
    /// (default 60) to be granted: when the holder lands, releases or its
    /// lease runs out. Without SECONDS after it, 60.
    #[arg(long, value_name = "SECONDS", num_args = 0..=1, default_missing_value = "60")]
    wait: Option<u64>,
    /// Same as --wait SECONDS (older spelling).
    #[arg(long, value_name = "SECONDS", hide = true)]
    wait_for: Option<u64>,
    /// Do not bring the worktree up to the trunk when a granted entity is
    /// older in the worktree than on the trunk.
    #[arg(long)]
    no_sync: bool,
}

/// The longest single request: simon holds a waiting claim open for at most
/// half a lease, so a longer wait is several requests in a row.
const POLL: Duration = Duration::from_secs(50);

pub fn call(args: CallArgs, json: bool) -> anyhow::Result<ExitCode> {
    let wait = args.wait.or(args.wait_for);
    let client = agent::client(agent::SHORT + POLL);
    let ids = agent::resolve_entities(&client, &args.entities)?;
    let started = Instant::now();
    let deadline = wait.map(|secs| started + Duration::from_secs(secs));
    let mut outcome = loop {
        let poll_ms = deadline.map(|d| {
            d.saturating_duration_since(Instant::now())
                .min(POLL)
                .as_millis() as u64
        });
        let outcome = match client.claim(&ids, &args.intent, wait.is_some(), poll_ms)? {
            Ok(outcome) => outcome,
            Err(reply) => return Err(agent::unexpected(&reply)),
        };
        match (&outcome, deadline) {
            (Claim::Queued(_), Some(d)) if Instant::now() < d => continue,
            _ => break outcome,
        }
    };
    let waited_ms = wait.map(|_| started.elapsed().as_millis() as u64);
    // A grant names the trunk it is from. If the worktree has an older copy
    // of a granted entity, editing it now would edit the old copy, which
    // then conflicts or is rejected as stale: bring the worktree up first.
    let mut synced = Value::Null;
    let mut stale: Vec<String> = Vec::new();
    if let Claim::Granted(body) = &mut outcome {
        if let Some(ms) = waited_ms {
            body["waited_ms"] = json!(ms);
        }
        let trunk = s(body, "trunk").to_string();
        let here = std::env::current_dir().ok();
        let dir = here.and_then(|h| agent::worktree_root(&h).ok());
        if let Some(dir) =
            dir.filter(|d| !trunk.is_empty() && agent::require_commit(d, &trunk).is_ok())
        {
            stale = agent::stale_entities(&dir, &trunk, &ids).unwrap_or_default();
            if !stale.is_empty() && !args.no_sync {
                synced = crate::cmd::flow::sync_worktree(&dir, &trunk)
                    .unwrap_or_else(|e| json!({"status": "error", "error": format!("{e:#}")}));
            }
        }
    }
    let st = Style::stdout();
    let (doc, code) = match &outcome {
        Claim::Granted(body) => (
            json!({"outcome": "granted", "response": body, "waited_ms": waited_ms, "stale": stale, "synced": synced}),
            ExitCode::SUCCESS,
        ),
        Claim::Denied(body) => (
            json!({"outcome": "denied", "response": body}),
            ExitCode::from(REFUSED),
        ),
        Claim::Queued(body) => (
            json!({"outcome": "queued", "response": body, "waited_ms": waited_ms}),
            ExitCode::from(REFUSED),
        ),
    };
    output::emit(json, &doc, |out| match &outcome {
        Claim::Granted(body) => {
            let lease = body.get("lease_ms").and_then(Value::as_i64).unwrap_or(0);
            let after = match waited_ms {
                Some(ms) if ms >= 1000 => {
                    format!(" after {} in line", dibs_client::time::human(ms as i64))
                }
                _ => String::new(),
            };
            writeln!(
                out,
                "{} {}{after}, for {}, renewed by any request you make",
                st.green("dibs"),
                ids.join(", "),
                dibs_client::time::human(lease)
            )?;
            let trunk = s(body, "trunk");
            let short = &trunk[..trunk.len().min(12)];
            match (stale.is_empty(), s(&synced, "status")) {
                (true, _) => writeln!(out, "  trunk {short}: your copy of these is current")?,
                (false, "") => writeln!(
                    out,
                    "  {} the trunk changed {} since your worktree met it; run dibs sync before you edit",
                    st.yellow("behind:"),
                    stale.join(", ")
                )?,
                (false, "conflict") => {
                    writeln!(
                        out,
                        "  {} the trunk changed {}; dibs sync stopped on a conflict in:",
                        st.red("behind:"),
                        stale.join(", ")
                    )?;
                    for f in synced["conflicts"].as_array().into_iter().flatten() {
                        writeln!(out, "    {}", f.as_str().unwrap_or(""))?;
                    }
                    writeln!(out, "  resolve them and git commit, or git merge --abort")?;
                }
                (false, "error") => writeln!(
                    out,
                    "  {} the trunk changed {}; bringing your worktree up failed ({}); run dibs sync",
                    st.red("behind:"),
                    stale.join(", "),
                    s(&synced, "error")
                )?,
                (false, status) => writeln!(
                    out,
                    "  {} the trunk changed {} since your worktree met it, so your worktree was brought up to trunk {short} ({}). Read the file again before you edit.",
                    st.yellow("synced:"),
                    stale.join(", "),
                    status.replace('_', " ")
                )?,
            }
            for h in body
                .get("headsup")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                writeln!(
                    out,
                    "  {} {} is coupled to {}, held by {} (\"{}\")",
                    st.yellow("heads-up:"),
                    s(h, "coupled"),
                    s(h, "entity"),
                    s(h, "agent"),
                    s(h, "intent")
                )?;
            }
            Ok(())
        }
        Claim::Denied(body) => {
            write_denial(out, &st, &body["error"])?;
            for line in next_steps(&body["error"], &ids, &args.intent) {
                writeln!(out, "  {line}")?;
            }
            Ok(())
        }
        Claim::Queued(body) => {
            let waited = waited_ms
                .map(|ms| format!(" after waiting {}", dibs_client::time::human(ms as i64)))
                .unwrap_or_default();
            writeln!(
                out,
                "{} in line at position {}{waited}",
                st.yellow("still waiting:"),
                body["position"]
            )?;
            for h in body
                .get("holders")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                writeln!(
                    out,
                    "  {} held by {} {}",
                    s(h, "entity"),
                    s(h, "agent"),
                    lease_left(h.get("expires"))
                )?;
            }
            writeln!(
                out,
                "  ask again with the same entities (dibs call ... --wait) to keep your place, or dibs release them and work elsewhere"
            )
        }
    })?;
    Ok(code)
}

/// How long to suggest waiting: long enough for a holder to land, short
/// enough to fit in one shell command of an agent (two minutes).
pub const SUGGESTED_WAIT_S: u64 = 100;

/// What to do after a denial, as commands to run: take a free entity, or
/// wait in line for the contested ones.
pub fn next_steps(error: &Value, wanted: &[String], intent: &str) -> Vec<String> {
    let intent = if intent.trim().is_empty() {
        "<what you will change>"
    } else {
        intent
    };
    let free: Vec<&str> = error
        .get("suggestions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let mut taken: Vec<String> = Vec::new();
    for h in error
        .get("holders")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        for key in ["entity", "via"] {
            let id = s(h, key);
            if !id.is_empty() && wanted.iter().any(|w| w == id) && !taken.iter().any(|t| t == id) {
                taken.push(id.to_string());
            }
        }
    }
    if taken.is_empty() {
        taken = wanted.to_vec();
    }
    let mut steps = vec!["next, pick one:".to_string()];
    if let Some(first) = free.first() {
        steps.push(format!(
            "  take a free one instead: dibs call {first} -m \"{intent}\"   (free nearby, best first: {})",
            free.join(", ")
        ));
    } else {
        steps.push(
            "  take other free work: dibs map shows what is held; anything not listed is free"
                .to_string(),
        );
    }
    steps.push(format!(
        "  or wait for it: dibs call {} -m \"{intent}\" --wait {SUGGESTED_WAIT_S}   (granted when the holder lands or its lease runs out; then run dibs sync to get their change)",
        taken.join(" ")
    ));
    steps
}

/// The human form of a denial: who has what, why, until when, and where to
/// work instead.
pub fn write_denial(out: &mut dyn Write, st: &Style, error: &Value) -> std::io::Result<()> {
    writeln!(out, "{} someone else has dibs", st.red("denied:"))?;
    for line in denial_lines(error) {
        writeln!(out, "  {line}")?;
    }
    Ok(())
}

/// The lines of a denial, shared with the edit hook.
pub fn denial_lines(error: &Value) -> Vec<String> {
    // simon lists one holder row per entity in the way, and again for each
    // claim that covers it indirectly. Say it once per agent: what that
    // agent claimed, its intent and the lease left.
    struct Holder {
        agent: String,
        queued: bool,
        intent: String,
        expires: Option<Value>,
        claimed: Vec<String>,
    }
    let mut holders: Vec<Holder> = Vec::new();
    for h in error
        .get("holders")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let queued = h.get("queued").and_then(Value::as_bool).unwrap_or(false);
        let claimed = match s(h, "via") {
            "" => s(h, "entity"),
            via => via,
        }
        .to_string();
        let i = match holders.iter().position(|x| {
            x.agent == s(h, "agent") && x.queued == queued && x.intent == s(h, "intent")
        }) {
            Some(i) => i,
            None => {
                holders.push(Holder {
                    agent: s(h, "agent").to_string(),
                    queued,
                    intent: s(h, "intent").to_string(),
                    expires: h.get("expires").cloned(),
                    claimed: Vec::new(),
                });
                holders.len() - 1
            }
        };
        if !holders[i].claimed.contains(&claimed) {
            holders[i].claimed.push(claimed);
        }
    }
    const SHOWN: usize = 4;
    let mut lines = Vec::new();
    for h in &holders {
        let verb = if h.queued {
            "is ahead in line for"
        } else {
            "holds"
        };
        let mut what = h.claimed[..h.claimed.len().min(SHOWN)].join(", ");
        if h.claimed.len() > SHOWN {
            what.push_str(&format!(" and {} more", h.claimed.len() - SHOWN));
        }
        lines.push(format!(
            "{} {verb} {what}: \"{}\", {}",
            h.agent,
            h.intent,
            lease_left(h.expires.as_ref())
        ));
    }
    let free: Vec<&str> = error
        .get("suggestions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if free.is_empty() {
        lines.push("no free entities nearby; pick other work, or dibs call ... --wait".into());
    } else {
        lines.push(format!("free nearby: {}", free.join(", ")));
    }
    lines
}

#[derive(clap::Args)]
pub struct ReleaseArgs {
    /// Entities to give back.
    #[arg(required = true)]
    entities: Vec<String>,
}

pub fn release(args: ReleaseArgs, json: bool) -> anyhow::Result<ExitCode> {
    let client = agent::client(agent::SHORT);
    let ids = agent::resolve_entities(&client, &args.entities)?;
    let body = expect_ok(client.release(&ids)?)?;
    output::emit(json, &body, |out| {
        let released: Vec<&str> = body
            .get("released")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|v| {
                v.as_str()
                    .or_else(|| v.get("entity").and_then(Value::as_str))
            })
            .collect();
        if released.is_empty() {
            writeln!(
                out,
                "nothing to release: you held none of {}",
                ids.join(", ")
            )
        } else {
            writeln!(out, "released {}", released.join(", "))
        }
    })?;
    Ok(ExitCode::SUCCESS)
}

#[derive(clap::Args)]
pub struct WhoArgs {
    /// One entity: a full id, or `name` / `path:name`.
    entity: String,
}

pub fn who(args: WhoArgs, json: bool) -> anyhow::Result<ExitCode> {
    let client = agent::client(agent::SHORT);
    let ids = agent::resolve_entities(&client, std::slice::from_ref(&args.entity))?;
    let Some(id) = ids.first() else {
        bail!("no entity given")
    };
    let body = expect_ok(client.who(id)?)?;
    let st = Style::stdout();
    output::emit(json, &body, |out| {
        match body.get("holder").filter(|h| !h.is_null()) {
            Some(h) => {
                let via = match s(h, "via") {
                    "" => String::new(),
                    v => format!(" through {v}"),
                };
                writeln!(
                    out,
                    "{id}: {}{via}, \"{}\", {}",
                    st.yellow(s(h, "agent")),
                    s(h, "intent"),
                    lease_left(h.get("expires"))
                )?;
            }
            None => writeln!(out, "{id}: {}", st.green("free"))?,
        }
        for c in body
            .get("inside")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            writeln!(
                out,
                "  inside: {} held by {}",
                s(c, "entity"),
                s(c, "agent")
            )?;
        }
        Ok(())
    })?;
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_for_the_shell() {
        assert_eq!(
            shell_quote("http://127.0.0.1:8080"),
            "http://127.0.0.1:8080"
        );
        assert_eq!(shell_quote("a b"), "'a b'");
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
        assert_eq!(shell_quote(""), "''");
    }

    #[test]
    fn denial_names_holder_and_suggestions() {
        let err = json!({
            "holders": [{"entity": "a.c#fn:f", "agent": "ann", "intent": "speed up f", "expires": "2999-01-01T00:00:00Z"}],
            "suggestions": ["a.c#fn:g", "a.c#fn:h"]
        });
        let lines = denial_lines(&err);
        assert!(
            lines[0].starts_with("ann holds a.c#fn:f: \"speed up f\","),
            "{lines:?}"
        );
        assert!(lines[0].ends_with("left"));
        assert_eq!(lines[1], "free nearby: a.c#fn:g, a.c#fn:h");
    }

    #[test]
    fn next_steps_offer_a_free_entity_and_a_wait() {
        let err = json!({
            "holders": [{"entity": "a.c#fn:f", "agent": "ann", "intent": "x", "expires": "2999-01-01T00:00:00Z"}],
            "suggestions": ["a.c#fn:g", "a.c#fn:h"]
        });
        let wanted = vec!["a.c#fn:f".to_string(), "a.c#fn:k".to_string()];
        let steps = next_steps(&err, &wanted, "speed up f");
        assert_eq!(steps[0], "next, pick one:");
        assert!(
            steps[1].contains("dibs call a.c#fn:g -m \"speed up f\"")
                && steps[1].contains("a.c#fn:g, a.c#fn:h"),
            "{steps:?}"
        );
        assert!(
            steps[2].contains("dibs call a.c#fn:f -m \"speed up f\" --wait 100"),
            "{steps:?}"
        );
        let none = next_steps(&json!({"holders": [], "suggestions": []}), &wanted, "");
        assert!(none[1].contains("dibs map"), "{none:?}");
        assert!(none[2].contains("dibs call a.c#fn:f a.c#fn:k"), "{none:?}");
    }

    #[test]
    fn denial_says_each_holder_once() {
        let row = |entity: &str, via: &str| json!({"entity": entity, "via": via, "agent": "ann", "intent": "speed up", "expires": "2999-01-01T00:00:00Z"});
        let err = json!({
            "holders": [
                row("a.c#file:*", ""), row("a.c#file:*", "a.c#fn:f"), row("a.c#fn:f", ""),
                row("a.c#fn:f", "a.c#file:*"), row("a.c#var:x", ""), row("a.c#var:y", ""), row("a.c#var:z", ""),
                {"entity": "a.c#fn:g", "agent": "bob", "intent": "fix g", "queued": true},
            ],
            "suggestions": []
        });
        let lines = denial_lines(&err);
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(
            lines[0].starts_with(
                "ann holds a.c#file:*, a.c#fn:f, a.c#var:x, a.c#var:y and 1 more: \"speed up\","
            ),
            "{lines:?}"
        );
        assert!(
            lines[1].starts_with("bob is ahead in line for a.c#fn:g: \"fix g\""),
            "{lines:?}"
        );
    }
}
