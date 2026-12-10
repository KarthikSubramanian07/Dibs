//! The tiling property on real code and on generated edits.
//!
//! Set `DIBS_TEST_C_REPO` to a checkout of a large C project (the numbers in
//! the documentation come from git.git) to run the real-code half. Without
//! it that half is skipped and says so.

use std::path::{Path, PathBuf};

use dibs_core::{FileIndex, index_file};
use proptest::prelude::*;

const FIXTURES: &[(&str, &str)] = &[
    ("sample.c", include_str!("fixtures/sample.c")),
    ("sample.py", include_str!("fixtures/sample.py")),
    ("sample.rs", include_str!("fixtures/sample.rs")),
    ("sample.go", include_str!("fixtures/sample.go")),
    ("sample.ts", include_str!("fixtures/sample.ts")),
    ("sample.js", include_str!("fixtures/sample.js")),
];

/// Chunks must tile the file: contiguous, non-empty, and their concatenation
/// is the file, byte for byte.
fn assert_tiles(index: &FileIndex, src: &[u8]) {
    let mut pos = 0;
    let mut rebuilt = Vec::with_capacity(src.len());
    for chunk in &index.chunks {
        assert_eq!(
            chunk.start, pos,
            "{}: gap or overlap at byte {pos}",
            index.path
        );
        assert!(
            chunk.end > chunk.start,
            "{}: empty chunk at byte {pos}",
            index.path
        );
        rebuilt.extend_from_slice(&src[chunk.start..chunk.end]);
        pos = chunk.end;
    }
    assert_eq!(pos, src.len(), "{}: chunks stop early", index.path);
    assert!(
        rebuilt == src,
        "{}: chunks do not reproduce the file",
        index.path
    );
    let mut ids: Vec<&str> = index.entities.iter().map(|e| e.id.as_str()).collect();
    ids.sort_unstable();
    let before = ids.len();
    ids.dedup();
    assert_eq!(before, ids.len(), "{}: duplicate entity id", index.path);
}

fn c_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if path.is_dir() {
            if name != ".git" {
                c_files(&path, out);
            }
        } else if matches!(path.extension().and_then(|e| e.to_str()), Some("c" | "h")) {
            out.push(path);
        }
    }
}

#[test]
fn every_c_file_of_a_real_repository_tiles() {
    let Some(root) = std::env::var_os("DIBS_TEST_C_REPO") else {
        eprintln!("skipped: DIBS_TEST_C_REPO is not set");
        return;
    };
    let root = PathBuf::from(root);
    let mut files = Vec::new();
    c_files(&root, &mut files);
    files.sort();
    assert!(!files.is_empty(), "no C files under {}", root.display());

    let (mut entities, mut with_errors, mut structural) = (0, 0, 0);
    for file in &files {
        let src = std::fs::read(file).expect("read");
        let rel = file
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let index = index_file(&rel, &src);
        assert_tiles(&index, &src);
        entities += index.entities.len() - 1;
        with_errors += usize::from(index.parse.error_nodes > 0);
        structural += usize::from(index.parse.structural_errors > 0);
    }
    eprintln!(
        "{} C files, {entities} entities, {with_errors} files with a parse error somewhere, \
         {structural} with one at file level",
        files.len()
    );
}

/// One generated edit, applied to a list of lines.
#[derive(Clone, Debug)]
enum Edit {
    Delete(usize),
    Duplicate(usize),
    Insert(usize, String),
    /// Cut a line in two pieces and drop the second.
    Truncate(usize, usize),
    Swap(usize, usize),
}

fn edit() -> impl Strategy<Value = Edit> {
    let junk = prop_oneof![
        Just("".to_string()),
        Just("}".to_string()),
        Just("{".to_string()),
        Just("#endif".to_string()),
        Just("#ifdef X".to_string()),
        Just("/* open".to_string()),
        Just("int added(void) { return 0; }".to_string()),
        Just("    def added(self):".to_string()),
        Just("\"".to_string()),
        "[ -~]{0,20}",
    ];
    prop_oneof![
        any::<usize>().prop_map(Edit::Delete),
        any::<usize>().prop_map(Edit::Duplicate),
        (any::<usize>(), junk).prop_map(|(at, text)| Edit::Insert(at, text)),
        (any::<usize>(), any::<usize>()).prop_map(|(at, cut)| Edit::Truncate(at, cut)),
        (any::<usize>(), any::<usize>()).prop_map(|(a, b)| Edit::Swap(a, b)),
    ]
}

fn apply(src: &str, edits: &[Edit]) -> String {
    let mut lines: Vec<String> = src.split_inclusive('\n').map(str::to_string).collect();
    for edit in edits {
        if lines.is_empty() {
            lines.push("\n".to_string());
        }
        let n = lines.len();
        match edit {
            Edit::Delete(at) => {
                lines.remove(at % n);
            }
            Edit::Duplicate(at) => {
                let line = lines[at % n].clone();
                lines.insert(at % n, line);
            }
            Edit::Insert(at, text) => lines.insert(at % (n + 1), format!("{text}\n")),
            Edit::Truncate(at, cut) => {
                let line = &mut lines[at % n];
                let mut cut = cut % (line.len() + 1);
                while !line.is_char_boundary(cut) {
                    cut -= 1;
                }
                line.truncate(cut);
            }
            Edit::Swap(a, b) => lines.swap(a % n, b % n),
        }
    }
    lines.concat()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(400))]

    /// Whatever happens to a file, broken syntax included, the index still
    /// tiles it.
    #[test]
    fn edited_files_still_tile(
        which in 0..FIXTURES.len(),
        edits in prop::collection::vec(edit(), 1..12),
    ) {
        let (path, src) = FIXTURES[which];
        let edited = apply(src, &edits);
        let index = index_file(path, edited.as_bytes());
        assert_tiles(&index, edited.as_bytes());
    }

    /// Arbitrary bytes, in every language.
    #[test]
    fn arbitrary_bytes_tile(
        which in 0..FIXTURES.len(),
        bytes in prop::collection::vec(any::<u8>(), 0..300),
    ) {
        let index = index_file(FIXTURES[which].0, &bytes);
        assert_tiles(&index, &bytes);
    }
}
