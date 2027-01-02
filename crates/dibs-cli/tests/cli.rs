//! The `dibs` binary end to end, in scratch Git repositories.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;

const DIBS: &str = env!("CARGO_BIN_EXE_dibs");

const BASE_C: &str = "\
#include <stdio.h>

#define LIMIT 10

static int clamp(int v)
{
\treturn v > LIMIT ? LIMIT : v;
}

int total(int a, int b)
{
\tint sum = a + b;
\treturn clamp(sum);
}
";

/// A scratch repository. Git runs without the user's configuration.
struct Scratch {
    dir: tempfile::TempDir,
}

impl Scratch {
    fn new() -> Scratch {
        let scratch = Scratch {
            dir: tempfile::tempdir().unwrap(),
        };
        scratch.git(&["init", "-q", "-b", "main"]);
        scratch
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    fn try_git(&self, args: &[&str]) -> Output {
        Command::new("git")
            .current_dir(self.path())
            .args(args)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .output()
            .expect("git runs")
    }

    fn git(&self, args: &[&str]) -> String {
        let out = self.try_git(args);
        assert!(
            out.status.success(),
            "git {args:?}: {}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn write(&self, name: &str, content: &str) -> PathBuf {
        let path = self.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
        path
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.path().join(name)).unwrap()
    }

    fn commit(&self, message: &str) -> String {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", message]);
        self.git(&["rev-parse", "HEAD"])
    }

    fn dibs(&self, args: &[&str]) -> Output {
        dibs_in(self.path(), args)
    }

    /// Run `dibs ... --json` and parse the one document it prints.
    fn json(&self, args: &[&str]) -> (Value, i32) {
        let out = self.dibs(&[args, &["--json"]].concat());
        let text = String::from_utf8(out.stdout).unwrap();
        assert_eq!(text.lines().count(), 1, "one JSON document: {text}");
        (
            serde_json::from_str(&text).unwrap(),
            out.status.code().unwrap(),
        )
    }

    /// Two branches that each add a function at the end of `calc.c`.
    fn two_branches_add_functions(&self) {
        self.write("calc.c", BASE_C);
        self.commit("Add calc");
        self.git(&["checkout", "-q", "-b", "left"]);
        self.write(
            "calc.c",
            &format!("{BASE_C}\nint twice(int v)\n{{\n\treturn total(v, v);\n}}\n"),
        );
        self.commit("Add twice");
        self.git(&["checkout", "-q", "main"]);
        self.git(&["checkout", "-q", "-b", "right"]);
        self.write(
            "calc.c",
            &format!("{BASE_C}\nint negate(int v)\n{{\n\treturn -v;\n}}\n"),
        );
        self.commit("Add negate");
        self.git(&["checkout", "-q", "left"]);
    }

    fn install_driver(&self) {
        self.write(".git/info/attributes", "*.c merge=dibs\n");
        self.git(&["config", "merge.dibs.name", "Dibs entity merge"]);
        let driver = format!("'{DIBS}' merge-driver %O %A %B %P");
        self.git(&["config", "merge.dibs.driver", &driver]);
    }
}

fn dibs_in(dir: &Path, args: &[&str]) -> Output {
    Command::new(DIBS)
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("dibs runs")
}

fn ids(entities: &Value) -> Vec<&str> {
    entities
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect()
}

#[test]
fn index_lists_entities_and_edges() {
    let repo = Scratch::new();
    repo.write("src/calc.c", BASE_C);
    repo.write("notes.txt", "hello\n");
    let head = repo.commit("Add calc");

    let (doc, code) = repo.json(&["index"]);
    assert_eq!(code, 0);
    assert_eq!(doc["rev"], Value::Null);
    assert_eq!(
        ids(&doc["entities"]),
        [
            "notes.txt#file:*",
            "src/calc.c#file:*",
            "src/calc.c#macro:LIMIT",
            "src/calc.c#fn:clamp",
            "src/calc.c#fn:total",
        ]
    );
    assert_eq!(
        doc["files"],
        serde_json::json!([
            {"path": "notes.txt", "language": null, "entities": 0, "error_nodes": 0, "structural_errors": 0},
            {"path": "src/calc.c", "language": "c", "entities": 3, "error_nodes": 0, "structural_errors": 0},
        ])
    );
    assert_eq!(
        doc["edges"],
        serde_json::json!([
            {"from": "src/calc.c#fn:clamp", "to": "src/calc.c#macro:LIMIT"},
            {"from": "src/calc.c#fn:total", "to": "src/calc.c#fn:clamp"},
        ])
    );
    let total = &doc["entities"][4];
    assert_eq!(total["kind"], "fn");
    assert_eq!(total["name"], "total");
    assert_eq!(
        (total["start_line"].as_u64(), total["end_line"].as_u64()),
        (Some(10), Some(14))
    );
    assert_eq!(total["refs"], serde_json::json!(["clamp"]));
    assert!(total["sig_hash"].as_str().unwrap().starts_with("b3:"));

    // The working tree moves on. `--rev` still reads the commit, and a
    // path limits the listing. Paths are relative to where dibs runs.
    repo.write("src/calc.c", &BASE_C.replace("int total", "int sum_of"));
    repo.write("src/new.py", "def f():\n    return 1\n");
    let (doc, _) = repo.json(&["index", "src"]);
    assert_eq!(
        ids(&doc["entities"]),
        [
            "src/calc.c#file:*",
            "src/calc.c#macro:LIMIT",
            "src/calc.c#fn:clamp",
            "src/calc.c#fn:sum_of",
            "src/new.py#file:*",
            "src/new.py#fn:f",
        ]
    );
    let (doc, _) = repo.json(&["index", "--rev", "HEAD", "src/calc.c"]);
    assert_eq!(doc["rev"], head.as_str());
    assert!(ids(&doc["entities"]).contains(&"src/calc.c#fn:total"));
    let out = dibs_in(&repo.path().join("src"), &["index", "calc.c"]);
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.contains("src/calc.c#fn:sum_of\t10-14\n"), "{text}");
    assert!(
        text.contains("src/calc.c#fn:clamp -> src/calc.c#macro:LIMIT\n"),
        "{text}"
    );

    let (doc, code) = repo.json(&["index", "missing"]);
    assert_eq!(code, 2);
    assert!(
        doc["error"]
            .as_str()
            .unwrap()
            .contains("no files under missing")
    );
}

#[test]
fn index_works_on_plain_files_outside_a_repository() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("calc.c"), BASE_C).unwrap();
    let out = dibs_in(dir.path(), &["index", "calc.c", "--json"]);
    assert!(out.status.success());
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        ids(&doc["entities"]),
        [
            "calc.c#file:*",
            "calc.c#macro:LIMIT",
            "calc.c#fn:clamp",
            "calc.c#fn:total"
        ]
    );
    let out = dibs_in(dir.path(), &["index"]);
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn footprint_between_commits_and_of_the_working_tree() {
    let repo = Scratch::new();
    repo.write("calc.c", BASE_C);
    let first = repo.commit("Add calc");
    repo.write("calc.c", &BASE_C.replace("a + b", "b + a"));
    let second = repo.commit("Swap");

    let (doc, code) = repo.json(&["footprint", "--base", &first, "--head", "HEAD"]);
    assert_eq!(code, 0);
    assert_eq!(
        doc,
        serde_json::json!({
            "base": first,
            "head": second,
            "files": [{"path": "calc.c", "status": "M"}],
            "entities": [{"id": "calc.c#fn:total", "change": "body"}],
        })
    );

    // Uncommitted work, including a file Git does not know yet.
    repo.write(
        "calc.c",
        &BASE_C.replace("static int clamp(int v)", "static int clamp(long v)"),
    );
    repo.write("extra.c", "int extra(void) { return 1; }\n");
    let (doc, _) = repo.json(&["footprint", "--base", "HEAD"]);
    assert_eq!(doc["head"], Value::Null);
    assert_eq!(
        doc["entities"],
        serde_json::json!([
            {"id": "calc.c#fn:clamp", "change": "sig"},
            {"id": "calc.c#fn:total", "change": "body"},
            {"id": "extra.c#file:*", "change": "add"},
            {"id": "extra.c#fn:extra", "change": "add"},
        ])
    );
    let out = repo.dibs(&["footprint", "--base", "HEAD"]);
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        "sig\tcalc.c#fn:clamp\nbody\tcalc.c#fn:total\nadd\textra.c#file:*\nadd\textra.c#fn:extra\n"
    );

    let (doc, code) = repo.json(&["footprint", "--base", "no-such-rev"]);
    assert_eq!(code, 2);
    assert!(doc["error"].as_str().unwrap().contains("unknown revision"));
}

#[test]
fn locate_names_the_entity_of_a_line() {
    let repo = Scratch::new();
    repo.write("src/calc.c", BASE_C);
    let (doc, code) = repo.json(&["locate", "--path", "src/calc.c", "--line", "12"]);
    assert_eq!(code, 0);
    assert_eq!(doc["path"], "src/calc.c");
    assert_eq!(doc["line"], 12);
    assert_eq!(doc["entity"]["id"], "src/calc.c#fn:total");
    let (doc, _) = repo.json(&["locate", "--path", "src/calc.c", "--line", "1"]);
    assert_eq!(doc["entity"]["id"], "src/calc.c#file:*");
    let out = repo.dibs(&["locate", "--path", "src/calc.c", "--line", "6"]);
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        "src/calc.c#fn:clamp\t5-8\n"
    );
    let (doc, code) = repo.json(&["locate", "--path", "src/calc.c", "--line", "99"]);
    assert_eq!(code, 2);
    assert!(doc["error"].as_str().unwrap().contains("lines 1 to 14"));
}

#[test]
fn merge_exits_zero_when_clean_and_one_on_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let write = |name: &str, content: &str| std::fs::write(dir.path().join(name), content).unwrap();
    write("base.c", BASE_C);
    write(
        "ours.c",
        &format!("{BASE_C}\nint twice(int v)\n{{\n\treturn total(v, v);\n}}\n"),
    );
    write(
        "theirs.c",
        &format!("{BASE_C}\nint negate(int v)\n{{\n\treturn -v;\n}}\n"),
    );
    let both = format!(
        "{BASE_C}\nint twice(int v)\n{{\n\treturn total(v, v);\n}}\n\nint negate(int v)\n{{\n\treturn -v;\n}}\n"
    );

    // Text mode: the result on standard output.
    let out = dibs_in(
        dir.path(),
        &["merge", "base.c", "ours.c", "theirs.c", "--path", "calc.c"],
    );
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8(out.stdout).unwrap(), both);

    // JSON mode with an output file.
    let out = dibs_in(
        dir.path(),
        &[
            "merge", "base.c", "ours.c", "theirs.c", "--path", "calc.c", "-o", "out.c", "--json",
        ],
    );
    assert_eq!(out.status.code(), Some(0));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        doc,
        serde_json::json!({
            "path": "calc.c",
            "clean": true,
            "conflicts": [],
            "stats": {
                "entities_total": 5, "taken_ours": 1, "taken_theirs": 1, "identical": 0,
                "line_merged": 0, "conflicted": 0, "order_changes": 0,
                "fallback_whole_file": false, "rescued_by_line_merge": false,
            },
            "output": "out.c",
            "merged": null,
        })
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("out.c")).unwrap(),
        both
    );

    // A real conflict: both change the same line.
    write("ours.c", &BASE_C.replace("a + b", "a + b + 1"));
    write("theirs.c", &BASE_C.replace("a + b", "a + b + 2"));
    let out = dibs_in(
        dir.path(),
        &["merge", "base.c", "ours.c", "theirs.c", "--json"],
    );
    assert_eq!(out.status.code(), Some(1));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["path"], "ours.c", "the path defaults to OURS");
    assert_eq!(doc["clean"], false);
    assert_eq!(
        doc["conflicts"],
        serde_json::json!([{"entity": "ours.c#fn:total", "reason": "both sides changed the same lines"}])
    );
    assert_eq!(doc["output"], Value::Null);
    assert!(doc["merged"].as_str().unwrap().contains(
        "<<<<<<< ours\n\tint sum = a + b + 1;\n=======\n\tint sum = a + b + 2;\n>>>>>>> theirs\n"
    ));
    let out = dibs_in(dir.path(), &["merge", "base.c", "ours.c", "theirs.c"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(
        String::from_utf8(out.stderr)
            .unwrap()
            .contains("conflict: ours.c#fn:total: both sides changed the same lines")
    );

    let out = dibs_in(dir.path(), &["merge", "base.c", "ours.c", "missing.c"]);
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn git_merge_conflicts_without_the_driver_and_is_clean_with_it() {
    let repo = Scratch::new();
    repo.two_branches_add_functions();

    // Plain Git: both branches appended at the same place.
    let plain = repo.try_git(&["merge", "--no-edit", "right"]);
    assert!(!plain.status.success(), "plain git merge must conflict");
    assert!(repo.read("calc.c").contains("<<<<<<<"));
    assert_eq!(
        repo.git(&["diff", "--name-only", "--diff-filter=U"]),
        "calc.c"
    );
    repo.git(&["merge", "--abort"]);

    // The same merge with the driver installed.
    repo.install_driver();
    let merged = repo.try_git(&["merge", "--no-edit", "right"]);
    assert!(
        merged.status.success(),
        "{}{}",
        String::from_utf8_lossy(&merged.stdout),
        String::from_utf8_lossy(&merged.stderr)
    );
    assert_eq!(
        repo.read("calc.c"),
        format!(
            "{BASE_C}\nint twice(int v)\n{{\n\treturn total(v, v);\n}}\n\nint negate(int v)\n{{\n\treturn -v;\n}}\n"
        )
    );
    assert_eq!(repo.git(&["status", "--porcelain"]), "");
    assert_eq!(repo.git(&["rev-list", "--count", "--merges", "HEAD"]), "1");
}

#[test]
fn the_driver_leaves_markers_and_a_conflict_in_git_when_both_change_a_line() {
    let repo = Scratch::new();
    repo.write("calc.c", BASE_C);
    repo.commit("Add calc");
    repo.install_driver();
    repo.git(&["checkout", "-q", "-b", "left"]);
    repo.write("calc.c", &BASE_C.replace("a + b", "a + b + 1"));
    repo.commit("Plus one");
    repo.git(&["checkout", "-q", "main"]);
    repo.git(&["checkout", "-q", "-b", "right"]);
    repo.write("calc.c", &BASE_C.replace("a + b", "a + b + 2"));
    repo.commit("Plus two");

    let merged = repo.try_git(&["merge", "--no-edit", "left"]);
    assert_eq!(merged.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&merged.stdout)
            .contains("CONFLICT (content): Merge conflict in calc.c")
    );
    assert!(repo.read("calc.c").contains(
        "<<<<<<< ours\n\tint sum = a + b + 2;\n=======\n\tint sum = a + b + 1;\n>>>>>>> theirs\n"
    ));
    assert_eq!(
        repo.git(&["diff", "--name-only", "--diff-filter=U"]),
        "calc.c"
    );
}

#[test]
fn the_driver_writes_over_ours_and_fails_loudly_when_it_cannot_read() {
    let dir = tempfile::tempdir().unwrap();
    let write = |name: &str, content: &str| std::fs::write(dir.path().join(name), content).unwrap();
    write("O", BASE_C);
    write("A", &BASE_C.replace("a + b", "b + a"));
    write("B", &BASE_C.replace("v > LIMIT", "v >= LIMIT"));
    let out = dibs_in(
        dir.path(),
        &["merge-driver", "O", "A", "B", "src/calc.c", "--json"],
    );
    assert_eq!(out.status.code(), Some(0));
    let doc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doc["path"], "src/calc.c");
    assert_eq!(doc["output"], "A");
    assert_eq!(doc["merged"], Value::Null);
    assert_eq!(doc["stats"]["taken_ours"], 1);
    assert_eq!(doc["stats"]["taken_theirs"], 1);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("A")).unwrap(),
        BASE_C
            .replace("a + b", "b + a")
            .replace("v > LIMIT", "v >= LIMIT")
    );

    // Above 128: Git stops the merge instead of recording a conflict.
    let out = dibs_in(
        dir.path(),
        &["merge-driver", "O", "A", "missing", "src/calc.c"],
    );
    assert_eq!(out.status.code(), Some(129));
}

/// Lines mean nothing in a binary file: two changes far apart still make a
/// file that neither side wrote.
#[test]
fn the_driver_keeps_ours_and_reports_a_conflict_for_a_binary_file() {
    let repo = Scratch::new();
    repo.install_driver();
    repo.write(".git/info/attributes", "* merge=dibs\n");
    let image = |changes: &[usize]| -> Vec<u8> {
        (0..20)
            .flat_map(|i| [if changes.contains(&i) { 200 } else { i as u8 }, 0, b'\n'])
            .collect()
    };
    let write = |changes: &[usize]| {
        std::fs::write(repo.path().join("img.bin"), image(changes)).unwrap();
    };
    write(&[]);
    repo.git(&["add", "-A"]);
    repo.git(&["commit", "-q", "-m", "base"]);
    repo.git(&["checkout", "-q", "-b", "theirs"]);
    write(&[15]);
    repo.git(&["commit", "-q", "-am", "theirs"]);
    repo.git(&["checkout", "-q", "main"]);
    write(&[2]);
    repo.git(&["commit", "-q", "-am", "ours"]);

    let out = repo.try_git(&["merge", "theirs"]);
    assert_eq!(out.status.code(), Some(1), "git merge should conflict");
    assert_eq!(
        repo.git(&["diff", "--name-only", "--diff-filter=U"]),
        "img.bin"
    );
    assert_eq!(
        std::fs::read(repo.path().join("img.bin")).unwrap(),
        image(&[2])
    );
}
