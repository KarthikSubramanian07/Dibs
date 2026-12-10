//! The two merges against `git merge-file` on triples cut from real history.
//!
//! Set `DIBS_TEST_C_REPO` to a clone of git.git. For every file under
//! `xdiff/`, take the list of its versions over time. A triple is a base
//! version, an older version as "ours" and a newer version as "theirs", so
//! the two sides carry unrelated changes that sometimes collide.
//!
//! Each triple goes through `git merge-file -p` and through `merge_lines`.
//! The verdicts must agree, and when both are clean so must the bytes. The
//! entity merge runs on the same triples: it may be clean where Git is not,
//! and never the other way round.

use std::path::Path;
use std::process::Command;

use dibs_core::{Markers, MergeOptions, Repo, index_file, merge_files, merge_lines};

fn git_lines(repo: &Path, args: &[&str]) -> Vec<String> {
    let out = Command::new("git")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?}");
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::to_string)
        .collect()
}

/// `git merge-file -p`: the merged bytes and the number of conflicts.
fn git_merge_file(dir: &Path, base: &[u8], ours: &[u8], theirs: &[u8]) -> (Vec<u8>, i32) {
    std::fs::write(dir.join("base"), base).unwrap();
    std::fs::write(dir.join("ours"), ours).unwrap();
    std::fs::write(dir.join("theirs"), theirs).unwrap();
    let out = Command::new("git")
        .current_dir(dir)
        .args([
            "merge-file",
            "-p",
            "-L",
            "ours",
            "-L",
            "base",
            "-L",
            "theirs",
            "ours",
            "base",
            "theirs",
        ])
        .output()
        .expect("git runs");
    let code = out.status.code().expect("exit code");
    assert!(
        (0..128).contains(&code),
        "git merge-file failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    (out.stdout, code)
}

/// Resolve every conflict block in `text` by taking one side.
fn resolve(text: &[u8], take_ours: bool) -> Vec<u8> {
    // 0: outside a block, 1: in the ours part, 2: in the theirs part.
    let mut state = 0;
    let mut out = Vec::new();
    for line in text.split_inclusive(|&b| b == b'\n') {
        match state {
            0 if line.starts_with(b"<<<<<<< ours") => state = 1,
            1 if line.starts_with(b"=======") => state = 2,
            2 if line.starts_with(b">>>>>>> theirs") => state = 0,
            0 => out.extend_from_slice(line),
            1 if take_ours => out.extend_from_slice(line),
            2 if !take_ours => out.extend_from_slice(line),
            _ => {}
        }
    }
    out
}

/// Call `each` with a name and the three versions of every triple. Returns
/// the number of files, or `None` when no repository was given.
fn each_triple(mut each: impl FnMut(&Path, String, &str, &[u8], &[u8], &[u8])) -> Option<usize> {
    let Some(root) = std::env::var_os("DIBS_TEST_C_REPO") else {
        eprintln!("skipped: DIBS_TEST_C_REPO is not set");
        return None;
    };
    let root = Path::new(&root);
    let repo = Repo::discover(root).expect("a git repository");
    let mut blobs = repo.blobs().unwrap();
    let scratch = tempfile::tempdir().unwrap();

    let files = git_lines(root, &["ls-files", "xdiff/*.c", "xdiff/*.h"]);
    assert!(
        !files.is_empty(),
        "no xdiff directory in {}",
        root.display()
    );
    for file in &files {
        // Oldest first. Versions where the file did not exist are dropped.
        let mut commits = git_lines(root, &["log", "--format=%H", "--no-merges", "--", file]);
        commits.reverse();
        let versions: Vec<(String, Vec<u8>)> = commits
            .into_iter()
            .filter_map(|c| blobs.read(&c, file).unwrap().map(|content| (c, content)))
            .collect();
        for (back, forward) in [(1, 1), (1, 2), (2, 1), (3, 5)] {
            for k in back..versions.len().saturating_sub(forward) {
                let name = format!("{file} base={} -{back} +{forward}", &versions[k].0[..12]);
                each(
                    scratch.path(),
                    name,
                    file,
                    &versions[k].1,
                    &versions[k - back].1,
                    &versions[k + forward].1,
                );
            }
        }
    }
    Some(files.len())
}

#[test]
fn line_merge_agrees_with_git_merge_file_on_real_history() {
    let (mut triples, mut both_clean, mut both_conflict) = (0, 0, 0);
    let mut git_conflict_between_equal_sides = 0;
    let mut verdict_mismatch = Vec::new();
    let mut text_mismatch = Vec::new();
    let Some(files) = each_triple(|scratch, name, _, base, ours, theirs| {
        let (git_text, git_conflicts) = git_merge_file(scratch, base, ours, theirs);
        let mine = merge_lines(base, ours, theirs, &Markers::default());
        triples += 1;
        match (git_conflicts == 0, mine.conflicts == 0) {
            (true, true) => {
                both_clean += 1;
                if git_text != mine.merged {
                    text_mismatch.push(name);
                }
            }
            (false, false) => both_conflict += 1,
            // Git sometimes reports a conflict whose two sides are the same
            // text. That is no disagreement about the result: either
            // resolution gives what the line merge produced.
            (false, true)
                if resolve(&git_text, true) == mine.merged
                    && resolve(&git_text, false) == mine.merged =>
            {
                git_conflict_between_equal_sides += 1;
            }
            _ => verdict_mismatch.push(format!(
                "{name}: git {git_conflicts}, dibs {}",
                mine.conflicts
            )),
        }
    }) else {
        return;
    };
    eprintln!(
        "{triples} triples from {} files: {both_clean} clean in both, {both_conflict} conflict in both, \
         {git_conflict_between_equal_sides} where git reports a conflict between equal sides, \
         {} verdict mismatches, {} clean text mismatches",
        files,
        verdict_mismatch.len(),
        text_mismatch.len()
    );
    for line in verdict_mismatch.iter().chain(&text_mismatch).take(20) {
        eprintln!("  mismatch: {line}");
    }
    assert!(
        triples >= 300,
        "expected a few hundred triples, got {triples}"
    );
    assert!(
        both_conflict > 0 && both_clean > 0,
        "the sample must exercise both verdicts"
    );
    assert!(
        verdict_mismatch.is_empty(),
        "verdicts differ from git merge-file"
    );
    assert!(
        text_mismatch.is_empty(),
        "clean merges differ from git merge-file"
    );
}

#[test]
fn entity_merge_is_never_worse_than_git_merge_file_on_real_history() {
    let (mut triples, mut same_text, mut other_text, mut both_conflict) = (0, 0, 0, 0);
    let (mut only_dibs_clean, mut fewer_conflicts, mut refused) = (0, 0, 0);
    let mut worse = Vec::new();
    let mut broken = Vec::new();
    let options = MergeOptions::default();
    if each_triple(|scratch, name, file, base, ours, theirs| {
        let (git_text, git_conflicts) = git_merge_file(scratch, base, ours, theirs);
        let mine = merge_files(file, base, ours, theirs, &options);
        triples += 1;
        if mine.clean {
            // A clean result has no more parse errors than the worse input.
            let errors = |src: &[u8]| index_file(file, src).parse.error_nodes;
            if errors(&mine.merged) > errors(ours) + errors(theirs) {
                broken.push(name.clone());
            }
        }
        match (git_conflicts == 0, mine.clean) {
            (true, true) if git_text == mine.merged => same_text += 1,
            (true, true) => other_text += 1,
            (false, true) => only_dibs_clean += 1,
            (false, false) => {
                both_conflict += 1;
                if (mine.conflicts.len() as i32) < git_conflicts {
                    fewer_conflicts += 1;
                }
            }
            // The entity merge refuses a clean line merge only when the
            // result would not have the entities of both sides.
            (true, false)
                if mine.conflicts.iter().any(|c| {
                    c.reason == dibs_core::merge::reason::WRONG_ENTITIES
                        || c.reason == dibs_core::merge::reason::DOES_NOT_PARSE
                        || c.reason == dibs_core::merge::reason::ADDED_TWICE
                }) =>
            {
                refused += 1;
                eprintln!("  refused: {name}: {:?}", mine.conflicts);
            }
            (true, false) => worse.push(format!("{name}: {:?}", mine.conflicts)),
        }
    })
    .is_none()
    {
        return;
    }
    eprintln!(
        "{triples} triples: {same_text} clean in both with the same text, {other_text} clean in both \
         with different text, {only_dibs_clean} clean only in the entity merge, {both_conflict} \
         conflict in both ({fewer_conflicts} of them with fewer conflicts in the entity merge), \
         {refused} where the entity merge refuses a clean line merge, {} where it is worse, \
         {} clean results that parse worse than their inputs",
        worse.len(),
        broken.len()
    );
    for line in worse.iter().chain(&broken).take(20) {
        eprintln!("  problem: {line}");
    }
    assert!(triples >= 300);
    assert!(worse.is_empty(), "a conflict where git merge-file is clean");
    assert!(broken.is_empty(), "a clean merge that does not parse");
}
