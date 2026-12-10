//! The corpus record, as written by `experiments/replay/corpus`. Only the
//! fields the replay uses are read; serde skips the rest.

use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use anyhow::{Context, Result};
use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
pub struct Record {
    pub merge: String,
    /// Number of merge bases. With more than one, `base` in `both` is only
    /// the first of them, not the virtual base git merges against.
    #[serde(default = "one")]
    pub bases: u32,
    #[serde(default)]
    pub date: String,
    pub mainline: bool,
    pub git: Verdict,
    #[serde(default)]
    pub theirs: Vec<Side>,
    #[serde(default)]
    pub both: Vec<Both>,
}

fn one() -> u32 {
    1
}

#[derive(Clone, Debug, Deserialize)]
pub struct Verdict {
    pub clean: bool,
    #[serde(default)]
    pub matches_auto: bool,
    #[serde(default)]
    pub conflict_files: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// One entry of `ours` or `theirs`.
#[derive(Clone, Debug, Deserialize)]
pub struct Side {
    pub path: String,
    #[serde(default)]
    pub status: String,
    pub base: Option<String>,
    pub side: Option<String>,
    #[serde(default)]
    pub base_mode: Option<String>,
    #[serde(default)]
    pub side_mode: Option<String>,
}

/// One entry of `both`.
#[derive(Clone, Debug, Deserialize)]
pub struct Both {
    pub path: String,
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
    pub result: Option<String>,
    #[serde(default)]
    pub base_mode: Option<String>,
    #[serde(default)]
    pub ours_mode: Option<String>,
    #[serde(default)]
    pub theirs_mode: Option<String>,
    #[serde(default)]
    pub result_mode: Option<String>,
    pub git_conflict: bool,
}

/// A mode that is not a plain file: a symbolic link or a submodule. The
/// executable bit (`100755`) is still a file.
pub fn special_mode(mode: &Option<String>) -> bool {
    matches!(mode.as_deref(), Some("120000") | Some("160000"))
}

/// The provenance block of `summary.json` next to a corpus, if present.
#[derive(Clone, Debug, Default, Deserialize, serde::Serialize)]
pub struct CorpusSummary {
    #[serde(default)]
    pub repo: String,
    #[serde(default)]
    pub head: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub extractor: String,
    #[serde(default)]
    pub git_version: String,
    #[serde(default)]
    pub corpus_sha256: String,
    #[serde(default)]
    pub corpus_bytes: u64,
    #[serde(default)]
    pub extracted_at: String,
    #[serde(default)]
    pub counts: serde_json::Value,
}

pub fn read_summary(corpus: &Path) -> Option<CorpusSummary> {
    let path = corpus.with_file_name("summary.json");
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// Line numbers (0-based) of records with a non-empty `both` list, without
/// parsing the JSON. The corpus writes `"both":[]` for an empty list.
pub fn lines_with_both(path: &Path) -> Result<(usize, Vec<usize>)> {
    let mut reader = open(path)?;
    let mut line = Vec::new();
    let (mut total, mut with) = (0, Vec::new());
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            break;
        }
        if !contains(&line, b"\"both\":[]") {
            with.push(total);
        }
        total += 1;
    }
    Ok((total, with))
}

pub fn open(path: &Path) -> Result<BufReader<Box<dyn Read + Send>>> {
    let file = std::fs::File::open(path).with_context(|| format!("open {}", path.display()))?;
    Ok(BufReader::with_capacity(1 << 20, Box::new(file)))
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE: &str = r#"{"repo":"t","merge":"m","p1":"a","p2":"b","base":"c","bases":1,"date":"2005-04-18T19:12:00Z","subject":"Merge x","mainline":true,"git":{"clean":false,"conflict_files":["a.c"],"auto_tree":"t","merge_tree":"u","matches_auto":false},"ours":[{"path":"a.c","status":"M","base":"1","side":"2"}],"theirs":[{"path":"a.c","status":"M","base":"1","side":"3"},{"path":"l","status":"T","base":"1","side":"4","side_mode":"120000"}],"both":[{"path":"a.c","base":"1","ours":"2","theirs":"3","result":"5","git_conflict":true}]}"#;

    #[test]
    fn parses_a_record_and_ignores_unknown_fields() {
        let r: Record = serde_json::from_str(LINE).unwrap();
        assert_eq!(r.merge, "m");
        assert!(r.mainline && !r.git.clean);
        assert_eq!(r.theirs.len(), 2);
        assert!(special_mode(&r.theirs[1].side_mode));
        assert!(!special_mode(&Some("100755".into())));
        assert_eq!(r.both[0].result.as_deref(), Some("5"));
        assert!(r.both[0].git_conflict);
    }

    #[test]
    fn finds_lines_with_both() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("m.jsonl");
        let empty = LINE.replace(
            r#""both":[{"path":"a.c","base":"1","ours":"2","theirs":"3","result":"5","git_conflict":true}]"#,
            r#""both":[]"#,
        );
        std::fs::write(&path, format!("{LINE}\n{empty}\n{LINE}\n")).unwrap();
        let (total, with) = lines_with_both(&path).unwrap();
        assert_eq!(total, 3);
        assert_eq!(with, vec![0, 2]);
    }
}
