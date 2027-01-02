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

/// A new mode, or a new commit in a submodule, changes what lands without
/// changing the text of any file.
#[test]
fn modes_and_submodules_are_changes_to_the_whole_file() {
    let (dir, base) = scratch();
    let root = dir.path();
    let gitlink = |path: &str, commit: &str| {
        let entry = format!("160000,{commit},{path}");
        git(root, &["update-index", "--add", "--cacheinfo", &entry]);
    };
    let whole = |path: &str, change| [(format!("{path}#file:*"), change)];
    let repo = Repo::discover(root).unwrap();
    let between = |from: &str, to: &str| -> Vec<(String, Change)> {
        footprint_between(&repo, from, Some(to))
            .unwrap()
            .entities
            .into_iter()
            .map(|e| (e.id, e.change))
            .collect()
    };

    git(root, &["update-index", "--chmod=+x", "src/lib.c"]);
    git(root, &["commit", "-q", "-m", "Executable"]);
    let chmod = git(root, &["rev-parse", "HEAD"]);
    assert_eq!(between(&base, &chmod), whole("src/lib.c", Change::Body));
    assert_eq!(between(&chmod, &base), whole("src/lib.c", Change::Body));

    // Next to a change of the text, the file comes first and once.
    std::fs::write(
        root.join("src/lib.c"),
        LIB.replace("return 2;", "return 3;"),
    )
    .unwrap();
    git(root, &["commit", "-q", "-am", "Change g, not executable"]);
    let both = git(root, &["rev-parse", "HEAD"]);
    assert_eq!(
        between(&chmod, &both),
        [
            ("src/lib.c#file:*".to_string(), Change::Body),
            ("src/lib.c#fn:g".to_string(), Change::Body)
        ]
    );

    // `ignore = all` in .gitmodules hides a submodule from a plain git diff.
    std::fs::write(
        root.join(".gitmodules"),
        "[submodule \"dep\"]\n\tpath = dep\n\turl = ./dep\n\tignore = all\n",
    )
    .unwrap();
    let modules = commit(root, "Modules");
    gitlink("dep", &base);
    git(root, &["commit", "-q", "-m", "Add dep"]);
    let added = git(root, &["rev-parse", "HEAD"]);
    gitlink("dep", &chmod);
    git(root, &["commit", "-q", "-m", "Move dep"]);
    let moved = git(root, &["rev-parse", "HEAD"]);
    assert_eq!(between(&modules, &added), whole("dep", Change::Add));
    assert_eq!(between(&added, &moved), whole("dep", Change::Body));
    assert_eq!(between(&moved, &modules), whole("dep", Change::Del));
}

#[test]
fn blank_lines_alone_are_still_no_footprint() {
    let (dir, base) = scratch();
    let root = dir.path();
    std::fs::write(root.join("src/lib.c"), LIB.replace("}\n\n", "}\n\n\n")).unwrap();
    commit(root, "Space");
    let repo = Repo::discover(root).unwrap();
    let fp = footprint_between(&repo, &base, Some("HEAD")).unwrap();
    assert_eq!((fp.files.len(), fp.entities.len()), (1, 0));
}

#[cfg(unix)]
#[test]
fn the_working_tree_footprint_sees_a_mode_change() {
    use std::os::unix::fs::PermissionsExt;
    let (dir, base) = scratch();
    let root = dir.path();
    std::fs::set_permissions(
        root.join("notes.txt"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    let repo = Repo::discover(root).unwrap();
    let fp = footprint_between(&repo, &base, None).unwrap();
    assert_eq!(short(&fp.entities), [("notes.txt#file:*", Change::Body)]);
}
