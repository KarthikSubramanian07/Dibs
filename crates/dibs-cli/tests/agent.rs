//! The agent commands against a real `simon`.
//!
//! The test builds simon from `simon/` with Go (or uses `SIMON_BIN`), starts
//! it on a free port over a bare repository with two agent worktrees, and
//! plays two agents through join, call, a denial, the edit hook, landing,
//! sync, a rejected landing and the receipt check. Without Go and without
//! `SIMON_BIN` the tests say so and pass without running, except where `CI`
//! is set: there they fail.

use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

const DIBS: &str = env!("CARGO_BIN_EXE_dibs");

const SOURCE: &str = "\
int helper(int x)
{
\treturn x + 1;
}

int f(int x)
{
\treturn helper(x) * 2;
}

int g(int x)
{
\treturn x - 1;
}

int h(int x)
{
\treturn x * x;
}
";

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// The simon binary: `SIMON_BIN`, or built once from the repository. `None`
/// means the test has to be skipped, which CI must not do unseen.
fn simon_bin() -> Option<PathBuf> {
    static BIN: OnceLock<Option<PathBuf>> = OnceLock::new();
    let bin = BIN
        .get_or_init(|| {
            if let Some(bin) = std::env::var_os("SIMON_BIN") {
                return Some(PathBuf::from(bin));
            }
            let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
            let out = root.join("target/simon-test/simon");
            let built = Command::new("go")
                .current_dir(root.join("simon"))
                .args(["build", "-o"])
                .arg(&out)
                .arg("./cmd/simon")
                .status()
                .ok()?;
            built.success().then_some(out)
        })
        .clone();
    if bin.is_none() {
        assert!(
            std::env::var_os("CI").is_none_or(|v| v.is_empty()),
            "cannot build simon (install Go or set SIMON_BIN)"
        );
        eprintln!("skipped: no simon (install Go or set SIMON_BIN)");
    }
    bin
}

struct Simon {
    child: Child,
    url: String,
}

impl Drop for Simon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn start_simon(bin: &Path, repo: &Path, data: &Path) -> Simon {
    let port = free_port();
    let child = Command::new(bin)
        .args(["--trunk", "main", "--check", "true", "--lease", "120s"])
        .arg("--repo")
        .arg(repo)
        .arg("--data")
        .arg(data)
        .arg("--dibs")
        .arg(DIBS)
        .arg("--listen")
        .arg(format!("127.0.0.1:{port}"))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let url = format!("http://127.0.0.1:{port}");
    let simon = Simon { child, url };
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let up = Command::new(DIBS)
            .args(["map", "--json"])
            .env("DIBS_URL", &simon.url)
            .output()
            .unwrap();
        // Up, and done trying to build the entity index (the start-up
        // events are run.start and then the index or index.error).
        let settled = up.status.success()
            && serde_json::from_slice::<Value>(&up.stdout).is_ok_and(|m| {
                m["index_rev"].as_str().is_some_and(|r| !r.is_empty())
                    || m["seq"].as_u64() >= Some(2)
            });
        if settled {
            return simon;
        }
        assert!(Instant::now() < deadline, "simon did not come up");
        std::thread::sleep(Duration::from_millis(100));
    }
}

struct Agent {
    env: Vec<(String, String)>,
    dir: PathBuf,
}

struct Out {
    code: i32,
    stdout: String,
    stderr: String,
}

impl Out {
    fn json(&self) -> Value {
        serde_json::from_str(self.stdout.trim())
            .unwrap_or_else(|e| panic!("{e}: {} / {}", self.stdout, self.stderr))
    }
}

fn dibs(env: &[(String, String)], dir: &Path, args: &[&str], stdin: Option<&str>) -> Out {
    let mut cmd = Command::new(DIBS);
    cmd.current_dir(dir)
        .args(args)
        .env_remove("DIBS_AGENT")
        .env_remove("DIBS_TOKEN");
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut input = child.stdin.take().unwrap();
        if let Some(text) = stdin {
            input.write_all(text.as_bytes()).unwrap();
        }
    }
    let out = child.wait_with_output().unwrap();
    Out {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).to_string(),
        stderr: String::from_utf8_lossy(&out.stderr).to_string(),
    }
}

fn join(url: &str, name: &str, dir: PathBuf) -> Agent {
    let env = vec![("DIBS_URL".to_string(), url.to_string())];
    let out = dibs(
        &env,
        &dir,
        &["--json", "join", name, "--model", "test-model"],
        None,
    );
    assert_eq!(out.code, 0, "{}", out.stderr);
    let j = out.json();
    assert_eq!(j["agent"], name);
    let mut env = env;
    env.push(("DIBS_AGENT".into(), name.into()));
    env.push(("DIBS_TOKEN".into(), j["token"].as_str().unwrap().into()));
    Agent { env, dir }
}

impl Agent {
    fn run(&self, args: &[&str]) -> Out {
        let mut full = vec!["--json"];
        full.extend_from_slice(args);
        dibs(&self.env, &self.dir, &full, None)
    }

    fn hook(&self, extra: &[&str], call: &Value) -> Out {
        let mut args = vec!["hook", "pre-edit"];
        args.extend_from_slice(extra);
        dibs(&self.env, &self.dir, &args, Some(&call.to_string()))
    }

    /// The post-command hook, as after a shell command in the worktree.
    fn after_command(&self, extra: &[&str]) -> Out {
        let mut args = vec!["hook", "post-command"];
        args.extend_from_slice(extra);
        let call = json!({"hook_event_name": "PostToolUse", "cwd": self.dir, "tool_name": "Bash",
                          "tool_input": {"command": "sed -i ..."}, "tool_response": {}});
        dibs(&self.env, &self.dir, &args, Some(&call.to_string()))
    }

    fn edit_call(&self, old: &str, new: &str) -> Value {
        json!({
            "hook_event_name": "PreToolUse",
            "cwd": self.dir,
            "tool_name": "Edit",
            "tool_input": {"file_path": self.dir.join("a.c"), "old_string": old, "new_string": new},
        })
    }

    fn replace(&self, old: &str, new: &str) {
        let path = self.dir.join("a.c");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains(old), "{old} not in {text}");
        std::fs::write(&path, text.replacen(old, new, 1)).unwrap();
    }
}

fn setup(root: &Path) -> PathBuf {
    let seed = root.join("seed");
    std::fs::create_dir_all(&seed).unwrap();
    git(&seed, &["init", "-q"]);
    std::fs::write(seed.join("a.c"), SOURCE).unwrap();
    git(&seed, &["add", "a.c"]);
    git(&seed, &["commit", "-qm", "seed"]);
    let trunk = root.join("trunk.git");
    git(root, &["clone", "-q", "--bare", "seed", "trunk.git"]);
    for name in ["ann", "bob"] {
        let wt = root.join("wt").join(name);
        git(
            &trunk,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                &format!("agent/{name}"),
                wt.to_str().unwrap(),
                "main",
            ],
        );
    }
    trunk
}

#[test]
fn agents_call_hook_land_sync_and_verify() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));

    // simon builds the map's entity index with `dibs index`. When it cannot
    // read the output, the map is empty: claims and the gate still work,
    // but short names, suggestions and heads-ups do not.
    let indexed = ann.run(&["map", "--all"]).json()["entities"]
        .as_array()
        .is_some_and(|e| !e.is_empty());
    if !indexed {
        eprintln!(
            "NOTE: simon's map has no entities (see its index.error event); testing with full ids and without suggestions"
        );
    }
    let name = |short: &'static str, full: &'static str| if indexed { short } else { full };

    // ann calls dibs on f by its short name.
    let out = ann.run(&["call", name("f", "a.c#fn:f"), "-m", "double faster"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["outcome"], "granted");
    assert_eq!(out.json()["response"]["entities"][0]["id"], "a.c#fn:f");

    // bob is told no, with ann's name and intent and free places nearby.
    let out = bob.run(&["call", name("a.c:f", "a.c#fn:f"), "-m", "rewrite f"]);
    assert_eq!(out.code, 1);
    let denied = out.json();
    assert_eq!(denied["outcome"], "denied");
    assert_eq!(denied["response"]["error"]["holders"][0]["agent"], "ann");
    assert_eq!(
        denied["response"]["error"]["holders"][0]["intent"],
        "double faster"
    );

    // The human form of who.
    let who = dibs(&bob.env, &bob.dir, &["who", name("f", "a.c#fn:f")], None);
    assert!(
        who.stdout.contains("ann") && who.stdout.contains("double faster"),
        "{}",
        who.stdout
    );

    // bob's editor hook stops an edit to f and says why.
    let out = bob.hook(&[], &bob.edit_call("helper(x) * 2", "helper(x) << 1"));
    assert_eq!(out.code, 0, "{}", out.stderr);
    let decision = out.json();
    let hso = &decision["hookSpecificOutput"];
    assert_eq!(hso["permissionDecision"], "deny");
    let reason = hso["permissionDecisionReason"].as_str().unwrap();
    assert!(
        reason.contains("ann holds a.c#fn:f")
            && reason.contains("double faster")
            && reason.contains("left"),
        "{reason}"
    );
    if indexed {
        assert!(reason.contains("free nearby: a.c#fn:"), "{reason}");
    }

    // Without dibs and without auto-claim, an edit to free h is stopped too.
    let out = bob.hook(&[], &bob.edit_call("x * x", "x * x * 1"));
    let reason = out.json()["hookSpecificOutput"]["permissionDecisionReason"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        reason.contains("Nobody holds it") && reason.contains("dibs call a.c#fn:h"),
        "{reason}"
    );

    // With auto-claim an edit to free g goes through and claims g.
    let out = bob.hook(&["--auto-claim"], &bob.edit_call("x - 1", "x - 2"));
    assert_eq!(out.code, 0);
    assert!(
        out.stdout.trim().is_empty(),
        "allowed edits print nothing: {}",
        out.stdout
    );
    let who = bob.run(&["who", "a.c#fn:g"]);
    assert_eq!(who.json()["holder"]["agent"], "bob");
    // And again on g: bob already holds it, still allowed.
    let out = bob.hook(&["--auto-claim"], &bob.edit_call("x - 1", "x - 3"));
    assert!(out.stdout.trim().is_empty(), "{}", out.stdout);
    // Auto-claim does not take what ann holds.
    let out = bob.hook(
        &["--auto-claim"],
        &bob.edit_call("helper(x) * 2", "helper(x) + helper(x)"),
    );
    assert_eq!(
        out.json()["hookSpecificOutput"]["permissionDecision"],
        "deny"
    );

    // A tool call that is not an edit is none of the hook's business.
    let out = bob.hook(
        &[],
        &json!({"tool_name": "Bash", "tool_input": {"command": "ls"}, "cwd": bob.dir}),
    );
    assert_eq!((out.code, out.stdout.trim()), (0, ""));

    // The map shows both claims.
    let map = ann.run(&["map"]).json();
    let held: Vec<&str> = map["holders"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h["entity"].as_str().unwrap())
        .collect();
    assert!(
        held.contains(&"a.c#fn:f") && held.contains(&"a.c#fn:g"),
        "{held:?}"
    );

    // ann changes f and lands; the commit is made for her.
    ann.replace("helper(x) * 2", "helper(x) << 1");
    let out = ann.run(&["land", "-m", "Shift instead of multiply"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    let landed = out.json();
    assert_eq!(landed["landed"], true);
    assert_eq!(landed["committed"], true);
    assert_eq!(landed["response"]["receipt"]["seq"], 1);
    assert_eq!(landed["response"]["receipt"]["agent"], "ann");
    let trunk_after = landed["response"]["trunk"].as_str().unwrap().to_string();
    assert_eq!(git(&trunk, &["rev-parse", "main"]), trunk_after);

    // bob edits g (uncommitted), syncs with the entity merge, then lands.
    bob.replace("x - 1", "x - 2");
    let out = bob.run(&["sync"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["status"], "fast_forward");
    let text = std::fs::read_to_string(bob.dir.join("a.c")).unwrap();
    assert!(
        text.contains("helper(x) << 1") && text.contains("x - 2"),
        "{text}"
    );
    let out = bob.run(&["land", "-m", "Subtract two"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["response"]["receipt"]["seq"], 2);

    // ann changes h without dibs: the gate says unclaimed.
    let out = ann.run(&["sync"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    ann.replace("x * x", "x * x + 0");
    let out = ann.run(&["land", "-m", "Touch h"]);
    assert_eq!(out.code, 1, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["reason"], "unclaimed");
    // The human form says what to do next.
    let human = dibs(&ann.env, &ann.dir, &["land"], None);
    assert!(
        human.stdout.contains("rejected: unclaimed") && human.stdout.contains("dibs call"),
        "{}",
        human.stdout
    );
    // With --claim the footprint is claimed for the landing and it goes in.
    let out = ann.run(&["land", "--claim", "-m", "Touch h"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["response"]["receipt"]["seq"], 3);
    let map = ann.run(&["map"]).json();
    assert_eq!(map["holders"].as_array().map(Vec::len), Some(0), "{map}");

    // A sync that has to merge: bob is one commit ahead on his branch.
    bob.replace("int g(int x)", "int g(int x) /* bob */");
    let out = bob.run(&["sync"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(
        out.json()["status"],
        "fast_forward",
        "uncommitted work rides along"
    );
    assert!(
        std::fs::read_to_string(bob.dir.join("a.c"))
            .unwrap()
            .contains("/* bob */")
    );

    // A sync that has to merge: bob commits g, ann lands helper, and the
    // entity merge puts the two together in one file without a conflict.
    git(&bob.dir, &["commit", "-qam", "bob marks g"]);
    let out = ann.run(&["call", "a.c#fn:helper", "-m", "inline helper"]);
    assert_eq!(out.code, 0, "{}", out.stdout);
    ann.replace("return x + 1;", "return 1 + x;");
    let out = ann.run(&["land", "-m", "Commute"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    let out = bob.run(&["sync"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["status"], "merged");
    let text = std::fs::read_to_string(bob.dir.join("a.c")).unwrap();
    assert!(
        text.contains("return 1 + x;") && text.contains("/* bob */"),
        "{text}"
    );

    // The ledger checks out, with the key fetched from simon.
    let out = ann.run(&["receipt", "verify", &simon.url]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    let report = out.json();
    assert_eq!(report["ok"], true);
    assert_eq!(report["count"], 4);
    // And from the ledger file with the key file simon wrote.
    let ledger = root.join("data/receipts.jsonl");
    let client = dibs_client::Client::new(
        dibs_client::Config {
            url: simon.url.clone(),
            agent: None,
            token: None,
        },
        Duration::from_secs(10),
    );
    let pubkey = client.pubkey().unwrap();
    assert!(pubkey.ok());
    {
        let key_file = root.join("pubkey.json");
        std::fs::write(&key_file, pubkey.body.to_string()).unwrap();
        let out = ann.run(&[
            "receipt",
            "verify",
            ledger.to_str().unwrap(),
            "--pubkey",
            key_file.to_str().unwrap(),
        ]);
        assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
        // A tampered ledger fails.
        let text = std::fs::read_to_string(&ledger)
            .unwrap()
            .replace("\"ann\"", "\"eve\"");
        let bad = root.join("bad.jsonl");
        std::fs::write(&bad, text).unwrap();
        let out = ann.run(&[
            "receipt",
            "verify",
            bad.to_str().unwrap(),
            "--pubkey",
            key_file.to_str().unwrap(),
        ]);
        assert_eq!(out.code, 1);
        assert_eq!(out.json()["ok"], false);
    }

    // Leaving releases everything.
    let out = bob.run(&["call", name("h", "a.c#fn:h"), "-m", "square"]);
    assert_eq!(out.code, 0);
    let out = bob.run(&["leave"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(ann.run(&["who", "a.c#fn:h"]).json()["holder"], Value::Null);
}

/// Making a file executable changes what lands, so the gate asks for dibs on
/// the file, and the receipt says so.
#[test]
fn a_mode_change_needs_dibs_on_the_file() {
    let Some(bin) = simon_bin() else {
        eprintln!("skipped: no simon (install Go or set SIMON_BIN)");
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));

    // On its own it used to be refused as nothing to land.
    git(&ann.dir, &["update-index", "--chmod=+x", "a.c"]);
    git(&ann.dir, &["commit", "-qm", "Executable"]);
    git(&ann.dir, &["reset", "-q", "--hard"]);
    let out = ann.run(&["land"]);
    assert_eq!(out.code, 1, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["reason"], "unclaimed");
    assert_eq!(ann.run(&["call", "a.c#file:*", "-m", "+x"]).code, 0);
    let out = ann.run(&["land"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(
        out.json()["response"]["receipt"]["entities"],
        json!([{"id": "a.c#file:*", "change": "body"}])
    );

    // Next to a change that is claimed it used to land unseen.
    assert_eq!(bob.run(&["sync"]).code, 0);
    assert_eq!(bob.run(&["call", "a.c#fn:g", "-m", "two"]).code, 0);
    bob.replace("x - 1", "x - 2");
    git(&bob.dir, &["add", "a.c"]);
    git(&bob.dir, &["update-index", "--chmod=-x", "a.c"]);
    git(&bob.dir, &["commit", "-qm", "Two"]);
    git(&bob.dir, &["reset", "-q", "--hard"]);
    let out = bob.run(&["land"]);
    assert_eq!(out.code, 1, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["reason"], "unclaimed");
}

#[test]
fn unknown_subcommands_run_dibs_name() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().canonicalize().unwrap();
    // A separate shell writes the script, so this test process never holds
    // a writable handle to it. On Linux a handle inherited by a child that
    // another test thread is forking makes the exec fail with "Text file
    // busy" (ETXTBSY).
    let made = Command::new("/bin/sh")
        .arg("-c")
        .arg(r#"printf '#!/bin/sh\necho "hello $*"\nexit 3\n' > "$1/dibs-hello" && chmod 755 "$1/dibs-hello""#)
        .arg("sh")
        .arg(&dir)
        .status()
        .unwrap();
    assert!(made.success());
    // Only the script's directory and the system's, so nothing on the
    // runner's PATH can answer for dibs-hello or dibs-no-such-thing.
    let path = format!("{}:/usr/bin:/bin", dir.display());
    let run = |args: &[&str]| {
        let out = Command::new(DIBS)
            .args(args)
            .env("PATH", &path)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        (out.status.code(), stdout, stderr)
    };

    let (code, stdout, stderr) = run(&["hello", "a", "--b"]);
    assert_eq!(
        (code, stdout.as_str()),
        (Some(3), "hello a --b"),
        "{stderr}"
    );

    let (code, stdout, stderr) = run(&["--json", "hello", "x"]);
    assert_eq!(
        (code, stdout.as_str()),
        (Some(3), "hello --json x"),
        "{stderr}"
    );

    let (code, _, stderr) = run(&["no-such-thing"]);
    assert_eq!(code, Some(2), "{stderr}");
    assert!(stderr.contains("not a dibs command"), "{stderr}");
}

#[test]
fn agent_commands_explain_a_missing_coordinator() {
    let out = Command::new(DIBS)
        .args(["--json", "call", "a.c#fn:f", "-m", "x"])
        .env("DIBS_URL", format!("http://127.0.0.1:{}", free_port()))
        .env("DIBS_TOKEN", "t")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert!(
        doc["error"]
            .as_str()
            .unwrap()
            .contains("cannot reach simon"),
        "{doc}"
    );

    // The hook lets the edit through when it cannot check, and says so.
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    git(&root, &["init", "-q"]);
    std::fs::write(root.join("a.c"), SOURCE).unwrap();
    let call = json!({"tool_name": "Edit", "cwd": root, "tool_input": {"file_path": "a.c", "old_string": "x - 1", "new_string": "x - 2"}});
    let env = vec![
        (
            "DIBS_URL".to_string(),
            format!("http://127.0.0.1:{}", free_port()),
        ),
        ("DIBS_AGENT".to_string(), "ann".to_string()),
        ("DIBS_TOKEN".to_string(), "t".to_string()),
    ];
    let out = dibs(&env, &root, &["hook", "pre-edit"], Some(&call.to_string()));
    assert_eq!((out.code, out.stdout.trim()), (0, ""));
    assert!(out.stderr.contains("edit allowed"), "{}", out.stderr);
    let out = dibs(
        &env,
        &root,
        &["hook", "pre-edit", "--fail-closed"],
        Some(&call.to_string()),
    );
    let doc = out.json();
    assert_eq!(doc["hookSpecificOutput"]["permissionDecision"], "deny");
}

/// `dibs land` commits a dirty tree first. With a merge half done, that
/// commit would carry conflict markers into the gate, so it refuses.
#[test]
fn land_refuses_an_unfinished_merge() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["config", "user.name", "t"]);
    git(&root, &["config", "user.email", "t@example.invalid"]);
    std::fs::write(root.join("a.c"), "int x = 1;\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "base"]);
    git(&root, &["checkout", "-q", "-b", "other"]);
    std::fs::write(root.join("a.c"), "int x = 2;\n").unwrap();
    git(&root, &["commit", "-q", "-am", "two"]);
    git(&root, &["checkout", "-q", "main"]);
    std::fs::write(root.join("a.c"), "int x = 3;\n").unwrap();
    git(&root, &["commit", "-q", "-am", "three"]);
    let merge = Command::new("git")
        .current_dir(&root)
        .args(["merge", "-q", "other"])
        .output()
        .unwrap();
    assert!(!merge.status.success(), "the merge should conflict");

    let env = vec![
        (
            "DIBS_URL".to_string(),
            format!("http://127.0.0.1:{}", free_port()),
        ),
        ("DIBS_AGENT".to_string(), "ann".to_string()),
        ("DIBS_TOKEN".to_string(), "t".to_string()),
    ];
    let out = dibs(&env, &root, &["--json", "land"], None);
    assert_ne!(out.code, 0);
    let doc = out.json();
    let err = doc["error"].as_str().unwrap_or_default();
    assert!(
        err.contains("merge is not finished") && err.contains("a.c"),
        "{doc}"
    );
    // Nothing was committed.
    let head = Command::new("git")
        .current_dir(&root)
        .args(["log", "-1", "--format=%s"])
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), "three");
}

/// Files changed by a shell command never pass the pre-edit hook. The
/// post-command hook looks at the worktree after each command instead.
#[test]
fn shell_changes_are_checked_after_the_command() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));

    let out = ann.run(&["call", "a.c#fn:f", "-m", "double faster"]);
    assert_eq!(out.code, 0, "{}", out.stderr);

    // Nothing changed: nothing to say.
    let out = bob.after_command(&["--auto-claim"]);
    assert_eq!((out.code, out.stdout.trim()), (0, ""), "{}", out.stderr);

    // bob rewrites f from the shell. The hook cannot stop it, so it asks
    // for the change to be undone, naming ann and her intent.
    bob.replace("helper(x) * 2", "helper(x) << 1");
    let out = bob.after_command(&["--auto-claim"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let doc = out.json();
    assert_eq!(doc["decision"], "block");
    assert_eq!(doc["hookSpecificOutput"]["hookEventName"], "PostToolUse");
    let reason = doc["reason"].as_str().unwrap();
    assert!(
        reason.contains("ann holds a.c#fn:f")
            && reason.contains("double faster")
            && reason.contains("dibs call a.c#fn:f -m")
            && reason.contains("--wait 100")
            && reason.contains("undo your change"),
        "{reason}"
    );
    // It says so again after the next command, until the change is gone.
    let again = bob.after_command(&["--auto-claim"]).json();
    assert!(
        again["reason"]
            .as_str()
            .is_some_and(|r| r.contains("ann holds a.c#fn:f") && r.contains("undo your change")),
        "{again}"
    );

    // bob undoes f and changes g instead, which is free: the hook claims it.
    bob.replace("helper(x) << 1", "helper(x) * 2");
    bob.replace("x - 1", "x + -1");
    let out = bob.after_command(&["--auto-claim"]);
    assert_eq!((out.code, out.stdout.trim()), (0, ""), "{}", out.stderr);
    let who = bob.run(&["who", "a.c#fn:g"]).json();
    assert_eq!(who["holder"]["agent"], "bob", "{who}");

    // Without --auto-claim, an unclaimed change is reported, not claimed.
    bob.replace("x * x", "x * x + 0");
    let out = bob.after_command(&[]);
    let reason = out.json()["reason"].as_str().unwrap().to_string();
    assert!(
        reason.contains("without dibs") && reason.contains("a.c#fn:h"),
        "{reason}"
    );
    assert_eq!(bob.run(&["who", "a.c#fn:h"]).json()["holder"], Value::Null);
}

/// Run 1 of the collide experiment: a claim was granted on a function the
/// trunk had changed since the agent's worktree was made, the agent edited
/// the old copy and the merge conflicted. A grant now brings the worktree
/// up, the hooks stop edits on an old copy, and a denial can wait in line.
#[test]
fn stale_grants_sync_hooks_stop_old_copies_and_waits_are_granted() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));
    let read = |agent: &Agent| std::fs::read_to_string(agent.dir.join("a.c")).unwrap();

    // ann changes f and lands. Her worktree is brought up to the new trunk.
    assert_eq!(ann.run(&["call", "a.c#fn:f", "-m", "shift"]).code, 0);
    ann.replace("helper(x) * 2", "helper(x) << 1");
    let out = ann.run(&["land", "-m", "Shift"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    let landed = out.json();
    assert_eq!(landed["synced"]["status"], "fast_forward", "{landed}");
    let new_trunk = git(&trunk, &["rev-parse", "main"]);
    assert_eq!(git(&ann.dir, &["rev-parse", "HEAD"]), new_trunk);

    // bob's worktree still has the old f. His grant on f brings it up.
    let out = bob.run(&["call", "a.c#fn:f", "-m", "rewrite f"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    let doc = out.json();
    assert_eq!(doc["stale"], json!(["a.c#fn:f"]), "{doc}");
    assert_eq!(doc["synced"]["status"], "fast_forward", "{doc}");
    assert_eq!(doc["response"]["trunk"], new_trunk.as_str());
    assert!(read(&bob).contains("helper(x) << 1"));
    // The human form says the worktree moved.
    let human = dibs(
        &bob.env,
        &bob.dir,
        &["call", "a.c#fn:f", "-m", "rewrite f"],
        None,
    );
    assert!(
        human.stdout.contains("your copy of these is current"),
        "{}",
        human.stdout
    );

    // ann lands g; bob claims g without the sync and then tries to edit it.
    assert_eq!(ann.run(&["call", "a.c#fn:g", "-m", "minus two"]).code, 0);
    ann.replace("x - 1", "x - 2");
    assert_eq!(ann.run(&["land", "-m", "Minus two"]).code, 0);
    let out = bob.run(&["call", "a.c#fn:g", "-m", "g too", "--no-sync"]);
    assert_eq!(out.json()["stale"], json!(["a.c#fn:g"]));
    assert_eq!(out.json()["synced"], Value::Null);
    let out = bob.hook(&["--auto-claim"], &bob.edit_call("x - 1", "x - 3"));
    let reason = out.json()["hookSpecificOutput"]["permissionDecisionReason"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        reason.contains("older than the trunk") && reason.contains("dibs sync"),
        "{reason}"
    );
    // After a sync the edit on the new text goes through.
    assert_eq!(bob.run(&["sync"]).code, 0);
    let out = bob.hook(&["--auto-claim"], &bob.edit_call("x - 2", "x - 3"));
    assert!(out.stdout.trim().is_empty(), "{}", out.stdout);

    // The same from the shell: ann lands h, bob changes his old h.
    assert_eq!(ann.run(&["call", "a.c#fn:h", "-m", "cube"]).code, 0);
    ann.replace("x * x", "x * x * x");
    assert_eq!(ann.run(&["land", "-m", "Cube"]).code, 0);
    assert_eq!(
        bob.run(&["call", "a.c#fn:h", "-m", "h", "--no-sync"]).code,
        0
    );
    bob.replace("x * x", "x * x + 0");
    let out = bob.after_command(&["--auto-claim"]);
    let reason = out.json()["reason"].as_str().unwrap().to_string();
    assert!(
        reason.contains("old copy") && reason.contains("dibs sync"),
        "{reason}"
    );

    // A denial names the commands to run next, and a wait is granted when
    // the holder lets go.
    assert_eq!(ann.run(&["call", "a.c#fn:helper", "-m", "inline"]).code, 0);
    let human = dibs(
        &bob.env,
        &bob.dir,
        &["call", "a.c#fn:helper", "-m", "speed"],
        None,
    );
    assert_eq!(human.code, 1);
    assert!(
        human.stdout.contains("next, pick one:")
            && human
                .stdout
                .contains("dibs call a.c#fn:helper -m \"speed\" --wait 100"),
        "{}",
        human.stdout
    );
    let waiter = {
        let env = bob.env.clone();
        let dir = bob.dir.clone();
        std::thread::spawn(move || {
            dibs(
                &env,
                &dir,
                &[
                    "--json",
                    "call",
                    "a.c#fn:helper",
                    "-m",
                    "speed",
                    "--wait",
                    "30",
                ],
                None,
            )
        })
    };
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(ann.run(&["release", "a.c#fn:helper"]).code, 0);
    let out = waiter.join().unwrap();
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    let doc = out.json();
    assert_eq!(doc["outcome"], "granted");
    assert!(doc["waited_ms"].as_u64().unwrap() >= 1000, "{doc}");
}

/// The name of a private method in JavaScript starts with `#`, so its id
/// has two.
#[test]
fn private_methods_can_be_claimed_go_stale_and_land() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));
    let source = "class A {\n  #p() {\n    return 1;\n  }\n\n  q() {\n    return 2;\n  }\n}\n";
    std::fs::write(ann.dir.join("p.js"), source).unwrap();
    let out = ann.run(&["land", "--claim", "-m", "Add A"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(bob.run(&["sync"]).code, 0);

    let id = "p.js#method:A.#p";
    let out = ann.run(&["call", id, "-m", "eleven"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    std::fs::write(ann.dir.join("p.js"), source.replace("1;", "11;")).unwrap();
    let out = ann.run(&["land", "-m", "Eleven"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    let receipt = &out.json()["response"]["receipt"];
    assert_eq!(receipt["entities"][0]["id"], id, "{receipt}");

    // bob's copy is from before that landing.
    let out = bob.run(&["call", id, "-m", "twelve", "--no-sync"]);
    assert_eq!(out.json()["stale"], json!([id]), "{}", out.stdout);
}

/// The post-command hook must not repeat a denial that the agent has
/// already acted on by taking the claim: the files are the same, the answer
/// is not.
#[test]
fn a_denial_ends_once_the_agent_holds_what_it_changed() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));

    bob.replace("x - 1", "x - 9");
    let out = bob.after_command(&[]);
    assert!(out.stdout.contains("without dibs"), "{}", out.stdout);
    assert_eq!(bob.run(&["call", "a.c#fn:g", "-m", "nine"]).code, 0);
    let out = bob.after_command(&[]);
    assert_eq!((out.code, out.stdout.trim()), (0, ""), "{}", out.stderr);

    // The same with --auto-claim, after waiting for the holder.
    assert_eq!(ann.run(&["call", "a.c#fn:f", "-m", "shift"]).code, 0);
    bob.replace("helper(x) * 2", "helper(x) << 1");
    let out = bob.after_command(&["--auto-claim"]);
    assert!(out.stdout.contains("ann holds a.c#fn:f"), "{}", out.stdout);
    assert_eq!(ann.run(&["release", "a.c#fn:f"]).code, 0);
    assert_eq!(bob.run(&["call", "a.c#fn:f", "-m", "shift"]).code, 0);
    let out = bob.after_command(&["--auto-claim"]);
    assert_eq!((out.code, out.stdout.trim()), (0, ""), "{}", out.stderr);
}

/// A claim the post-command hook made can end without the hook hearing of
/// it, for example when the lease runs out during a long command.
#[test]
fn auto_claim_notices_a_claim_it_lost() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));
    let holder = |id: &str| ann.run(&["who", id]).json()["holder"]["agent"].clone();

    bob.replace("x - 1", "x - 9");
    let out = bob.after_command(&["--auto-claim"]);
    assert_eq!((out.code, out.stdout.trim()), (0, ""), "{}", out.stderr);
    assert_eq!(holder("a.c#fn:g"), "bob");

    // Lost and free: the next change claims it again.
    assert_eq!(bob.run(&["release", "a.c#fn:g"]).code, 0);
    bob.replace("x - 9", "x - 8");
    let out = bob.after_command(&["--auto-claim"]);
    assert_eq!((out.code, out.stdout.trim()), (0, ""), "{}", out.stderr);
    assert_eq!(holder("a.c#fn:g"), "bob");

    // Lost to ann: bob is told, also when the next change is elsewhere.
    assert_eq!(bob.run(&["release", "a.c#fn:g"]).code, 0);
    assert_eq!(ann.run(&["call", "a.c#fn:g", "-m", "seven"]).code, 0);
    std::fs::write(bob.dir.join("new.txt"), "new\n").unwrap();
    let out = bob.after_command(&["--auto-claim"]);
    assert!(
        out.stdout.contains("ann holds a.c#fn:g") && out.stdout.contains("seven"),
        "{} {}",
        out.stdout,
        out.stderr
    );
    assert_eq!(holder("new.txt#file:*"), "bob");
}

/// simon takes at most 256 entities in one request.
#[test]
fn auto_claim_covers_a_command_that_changes_hundreds_of_functions() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let write = |value: &str| {
        let text: String = (0..300)
            .map(|i| format!("int f{i}(void)\n{{\n\treturn {value};\n}}\n\n"))
            .collect();
        std::fs::write(ann.dir.join("many.c"), text).unwrap();
    };
    write("1");
    assert_eq!(ann.run(&["call", "many.c#file:*", "-m", "add"]).code, 0);
    assert_eq!(ann.run(&["land", "-m", "Add"]).code, 0);
    write("2");
    let out = ann.after_command(&["--auto-claim"]);
    assert_eq!((out.code, out.stdout.trim()), (0, ""), "{}", out.stderr);
    for id in ["many.c#fn:f0", "many.c#fn:f299"] {
        assert_eq!(ann.run(&["who", id]).json()["holder"]["agent"], "ann");
    }
}

/// Git quotes names that are not ASCII unless it is asked for `-z`.
#[test]
fn files_with_other_letters_in_their_names_are_checked_too() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));

    // Untracked, then tracked.
    std::fs::write(ann.dir.join("é.c"), SOURCE).unwrap();
    let out = ann.after_command(&[]);
    assert!(out.stdout.contains("é.c#file:*"), "{}", out.stdout);
    let out = ann.run(&["land", "--claim", "-m", "Add"]);
    assert_eq!(out.code, 0, "{} {}", out.stdout, out.stderr);
    assert_eq!(bob.run(&["sync"]).code, 0);
    let edit = |agent: &Agent, new: &str| {
        std::fs::write(agent.dir.join("é.c"), SOURCE.replace("x - 1", new)).unwrap();
    };
    edit(&ann, "x - 2");
    let out = ann.after_command(&[]);
    assert!(out.stdout.contains("é.c#fn:g"), "{}", out.stdout);

    // A conflict names the file as it is, in the gate and in the worktree.
    assert_eq!(ann.run(&["land", "--claim", "-m", "Two"]).code, 0);
    edit(&bob, "x - 3");
    git(&bob.dir, &["commit", "-qam", "three"]);
    let out = bob.run(&["sync"]);
    assert_eq!(out.code, 1, "{} {}", out.stdout, out.stderr);
    assert_eq!(out.json()["conflicts"], json!(["é.c"]));
    let out = bob.run(&["land"]);
    let error = out.json()["error"].as_str().unwrap().to_string();
    assert!(error.ends_with(": é.c"), "{error}");
}

/// Git exits 0 when a merge worked but the uncommitted changes it had
/// stashed do not apply on top, and leaves conflict markers in the files.
#[test]
fn sync_reports_uncommitted_work_that_conflicts_with_the_trunk() {
    let Some(bin) = simon_bin() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let trunk = setup(&root);
    let simon = start_simon(&bin, &trunk, &root.join("data"));
    let ann = join(&simon.url, "ann", root.join("wt/ann"));
    let bob = join(&simon.url, "bob", root.join("wt/bob"));

    ann.replace("helper(x) * 2", "helper(x) << 1");
    assert_eq!(ann.run(&["land", "--claim", "-m", "Shift"]).code, 0);
    bob.replace("helper(x) * 2", "helper(x) * 222");
    let out = bob.run(&["sync"]);
    assert_eq!(out.code, 1, "{} {}", out.stdout, out.stderr);
    let doc = out.json();
    assert_eq!(doc["status"], "conflict", "{doc}");
    assert_eq!(doc["conflicts"], json!(["a.c"]), "{doc}");
    // The edit as it was is where the document says.
    let stash = doc["stash"].as_str().unwrap();
    let kept = git(&bob.dir, &["show", &format!("{stash}:a.c")]);
    assert!(kept.contains("helper(x) * 222"), "{kept}");

    // Asking again does not turn it into a success, and the advice does not
    // name a merge that is not there.
    let human = dibs(&bob.env, &bob.dir, &["sync"], None);
    assert_eq!(human.code, 1, "{}", human.stdout);
    assert!(
        human.stdout.contains("git add") && human.stdout.contains("git stash"),
        "{}",
        human.stdout
    );
    assert!(!human.stdout.contains("merge --abort"), "{}", human.stdout);
    let out = bob.run(&["land", "-m", "Much more"]);
    assert_eq!(out.code, 2, "{}", out.stdout);
    let error = out.json()["error"].as_str().unwrap().to_string();
    assert!(
        error.contains("a.c") && error.contains("git stash") && !error.contains("merge --abort"),
        "{error}"
    );
}
