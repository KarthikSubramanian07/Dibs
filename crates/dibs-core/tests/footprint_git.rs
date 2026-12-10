//! Footprints between real Git trees, in a scratch repository.

use std::path::Path;
use std::process::Command;

use dibs_core::{Change, Repo, footprint_between};

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .expect("git runs");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn commit(dir: &Path, message: &str) -> String {
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", message]);
    git(dir, &["rev-parse", "HEAD"])
}

const LIB: &str =
    "#include <stdio.h>\n\nint f(void)\n{\n\treturn 1;\n}\n\nint g(void)\n{\n\treturn 2;\n}\n";

fn scratch() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    git(dir.path(), &["init", "-q", "-b", "trunk"]);
    std::fs::create_dir(dir.path().join("src")).unwrap();
    std::fs::write(dir.path().join("src/lib.c"), LIB).unwrap();
    std::fs::write(dir.path().join("notes.txt"), "one\n").unwrap();
    std::fs::write(dir.path().join("gone.c"), "int gone;\n").unwrap();
    let base = commit(dir.path(), "Base");
    (dir, base)
}

fn short(entries: &[dibs_core::FootprintEntry]) -> Vec<(&str, Change)> {
    entries.iter().map(|e| (e.id.as_str(), e.change)).collect()
}

#[test]
fn footprint_between_two_commits() {
    let (dir, base) = scratch();
    let root = dir.path();
    std::fs::write(
        root.join("src/lib.c"),
        LIB.replace("return 2;", "return 3;"),
    )
    .unwrap();
    std::fs::write(root.join("notes.txt"), "two\n").unwrap();
    std::fs::remove_file(root.join("gone.c")).unwrap();
    std::fs::write(root.join("new.py"), "def fresh():\n    return 1\n").unwrap();
    let head = commit(root, "Change");

    let repo = Repo::discover(root).unwrap();
    let fp = footprint_between(&repo, &base, Some("HEAD")).unwrap();
    assert_eq!(fp.base, base);
    assert_eq!(fp.head.as_deref(), Some(head.as_str()));
    assert_eq!(
        fp.files
            .iter()
            .map(|f| (f.path.as_str(), f.status))
            .collect::<Vec<_>>(),
        [
            ("gone.c", 'D'),
            ("new.py", 'A'),
            ("notes.txt", 'M'),
            ("src/lib.c", 'M')
        ]
    );
    assert_eq!(
        short(&fp.entities),
        [
            ("gone.c#file:*", Change::Del),
            ("gone.c#var:gone", Change::Del),
            ("new.py#file:*", Change::Add),
            ("new.py#fn:fresh", Change::Add),
            ("notes.txt#file:*", Change::Body),
            ("src/lib.c#fn:g", Change::Body),
        ]
    );

    // The reverse direction swaps adds and deletes.
    let back = footprint_between(&repo, "HEAD", Some(&base)).unwrap();
    assert!(
        back.entities
            .iter()
            .any(|e| e.id == "gone.c#var:gone" && e.change == Change::Add)
    );
    assert!(
        back.entities
            .iter()
            .any(|e| e.id == "new.py#fn:fresh" && e.change == Change::Del)
    );
}

#[test]
fn footprint_against_the_working_tree_sees_uncommitted_and_untracked_work() {
    let (dir, base) = scratch();
    let root = dir.path();
    std::fs::write(
        root.join("src/lib.c"),
        LIB.replace("int f(void)", "int f(int x)"),
    )
    .unwrap();
    std::fs::write(root.join("src/extra.c"), "int extra;\n").unwrap();
    std::fs::write(root.join(".gitignore"), "ignored.c\n").unwrap();
    std::fs::write(root.join("ignored.c"), "int ignored;\n").unwrap();

    // Discovery works from a subdirectory.
    let repo = Repo::discover(&root.join("src")).unwrap();
    let fp = footprint_between(&repo, &base, None).unwrap();
    assert_eq!(fp.head, None);
    assert_eq!(
        short(&fp.entities),
        [
            (".gitignore#file:*", Change::Add),
            ("src/extra.c#file:*", Change::Add),
            ("src/extra.c#var:extra", Change::Add),
            ("src/lib.c#fn:f", Change::Sig),
        ]
    );
}

#[test]
fn an_unknown_revision_is_an_error() {
    let (dir, _) = scratch();
    let repo = Repo::discover(dir.path()).unwrap();
    let err = footprint_between(&repo, "no-such-branch", None).unwrap_err();
    assert!(err.to_string().contains("no-such-branch"), "{err}");
}

#[test]
fn no_changes_means_an_empty_footprint() {
    let (dir, base) = scratch();
    let repo = Repo::discover(dir.path()).unwrap();
    let fp = footprint_between(&repo, &base, Some("HEAD")).unwrap();
    assert!(fp.files.is_empty() && fp.entities.is_empty());
    let fp = footprint_between(&repo, &base, None).unwrap();
    assert!(fp.files.is_empty() && fp.entities.is_empty());
}
