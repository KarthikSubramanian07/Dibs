//! The work done for one corpus record: replay every both-changed file
//! through the engines, and work out the footprint of the topic the merge
//! brought in.

use std::collections::{BTreeMap, HashSet};

use anyhow::Result;
use dibs_core::{Language, file_entity_id, footprint_of_files};
use serde::{Deserialize, Serialize};

use crate::blobs::BlobReader;
use crate::corpus::{Record, special_mode};
use crate::engines::{Call, Engine, Workspace};

/// Files larger than this are not merged or parsed. Generated files and
/// translations reach this size, source files almost never do.
pub const MAX_BYTES: usize = 2 << 20;

/// The replay of one both-changed file.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FileReplay {
    pub path: String,
    /// The grammar dibs has for this path, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// Git reported this path as conflicted in the corpus.
    pub git_conflict: bool,
    /// Why the file was not replayed. No calls when set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<String>,
    /// Both sides added the file (no base).
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    pub add_add: bool,
    /// The merge commit has a regular file at this path to compare with.
    pub has_result: bool,
    /// For files with a grammar: the entity footprints of the two sides
    /// share at least one entity.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entity_overlap: Option<bool>,
    /// Every engine of the run was called on this file (see [`Plan`]).
    #[serde(default)]
    pub all_engines: bool,
    pub calls: BTreeMap<Engine, Call>,
}

/// Which engines run on which file. `full` engines run on every replayed
/// file. `subset` engines (the slow ones) run on every file git reported as
/// conflicted and on a seeded sample of the other files, chosen by a hash
/// of the merge id and the path so that the choice does not depend on the
/// order or the number of workers.
#[derive(Clone, Debug)]
pub struct Plan {
    pub full: Vec<Engine>,
    pub subset: Vec<Engine>,
    pub clean_rate: f64,
    pub seed: u64,
}

impl Plan {
    pub fn picks(&self, merge: &str, path: &str, git_conflict: bool) -> bool {
        git_conflict || unit_hash(self.seed, merge, path) < self.clean_rate
    }
}

/// A number in `[0, 1)` from the seed, merge and path.
pub fn unit_hash(seed: u64, merge: &str, path: &str) -> f64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ seed;
    for b in merge.bytes().chain([0]).chain(path.bytes()) {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let mut z = h.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    (z >> 11) as f64 / (1u64 << 53) as f64
}

/// The replay of one merge.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MergeReplay {
    pub idx: usize,
    pub merge: String,
    pub date: String,
    pub mainline: bool,
    pub git_clean: bool,
    pub matches_auto: bool,
    pub git_error: bool,
    /// Paths git reported as conflicted that are not among the replayed
    /// files (rename conflicts, or files that were skipped).
    pub uncovered_conflicts: usize,
    pub files: Vec<FileReplay>,
}

pub fn replay_merge(
    idx: usize,
    rec: &Record,
    blobs: &mut BlobReader,
    ws: &Workspace,
    plan: &Plan,
) -> Result<MergeReplay> {
    let mut files = Vec::with_capacity(rec.both.len());
    for b in &rec.both {
        let lang = Language::from_path(&b.path).map(|l| l.name().to_string());
        let mut file = FileReplay {
            path: b.path.clone(),
            lang: lang.clone(),
            git_conflict: b.git_conflict,
            skipped: None,
            add_add: b.base.is_none(),
            has_result: false,
            entity_overlap: None,
            all_engines: false,
            calls: BTreeMap::new(),
        };
        let skip = |mut f: FileReplay, why: &str| {
            f.skipped = Some(why.to_string());
            f
        };
        if rec.bases > 1 {
            files.push(skip(file, "several merge bases"));
            continue;
        }
        let (Some(ours_id), Some(theirs_id)) = (&b.ours, &b.theirs) else {
            files.push(skip(file, "deleted on one side"));
            continue;
        };
        if special_mode(&b.base_mode) || special_mode(&b.ours_mode) || special_mode(&b.theirs_mode)
        {
            files.push(skip(file, "symbolic link or submodule"));
            continue;
        }
        let base = match &b.base {
            Some(id) => blobs.read(id)?,
            None => Some(Vec::new()),
        };
        let (Some(base), Some(ours), Some(theirs)) =
            (base, blobs.read(ours_id)?, blobs.read(theirs_id)?)
        else {
            files.push(skip(file, "blob not readable"));
            continue;
        };
        if [&base, &ours, &theirs].iter().any(|v| v.len() > MAX_BYTES) {
            files.push(skip(file, "larger than 2 MiB"));
            continue;
        }
        if [&base, &ours, &theirs].iter().any(|v| is_binary(v)) {
            files.push(skip(file, "binary"));
            continue;
        }
        let result = match (&b.result, special_mode(&b.result_mode)) {
            (Some(id), false) => blobs.read(id)?,
            _ => None,
        };
        file.has_result = result.is_some();
        if lang.is_some() {
            let base_opt = b.base.as_ref().map(|_| base.as_slice());
            let mine = ids(&b.path, base_opt, Some(&ours));
            let other = ids(&b.path, base_opt, Some(&theirs));
            file.entity_overlap = Some(mine.intersection(&other).next().is_some());
        }
        ws.stage(&base, &ours, &theirs)?;
        file.all_engines =
            plan.subset.is_empty() || plan.picks(&rec.merge, &b.path, b.git_conflict);
        let subset: &[Engine] = if file.all_engines { &plan.subset } else { &[] };
        for &engine in plan.full.iter().chain(subset) {
            let (call, _) = ws.run(engine, &b.path, [&base, &ours, &theirs], result.as_deref());
            file.calls.insert(engine, call);
        }
        files.push(file);
    }
    let replayed: HashSet<&str> = files
        .iter()
        .filter(|f| f.skipped.is_none())
        .map(|f| f.path.as_str())
        .collect();
    let uncovered_conflicts = rec
        .git
        .conflict_files
        .iter()
        .filter(|p| !replayed.contains(p.as_str()))
        .count();
    Ok(MergeReplay {
        idx,
        uncovered_conflicts,
        merge: rec.merge.clone(),
        date: rec.date.clone(),
        mainline: rec.mainline,
        git_clean: rec.git.clean,
        matches_auto: rec.git.matches_auto,
        git_error: rec.git.error.is_some(),
        files,
    })
}

fn ids(path: &str, old: Option<&[u8]>, new: Option<&[u8]>) -> HashSet<String> {
    footprint_of_files(path, old, new)
        .into_iter()
        .map(|e| e.id)
        .collect()
}

/// Git's rule: a NUL byte in the first 8000 bytes makes a file binary.
pub fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8000)].contains(&0)
}

/// What one topic (the second parent of a mainline merge) changed, relative
/// to the merge base.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Topic {
    pub idx: usize,
    pub merge: String,
    pub date: String,
    pub git_clean: bool,
    pub git_error: bool,
    /// Paths the topic changed.
    pub files: Vec<String>,
    /// Entities the topic changed. Files without a grammar, or that could
    /// not be read, count as their whole-file entity. A file whose change
    /// touches no entity (only blank lines, or only its mode) also counts as
    /// its whole-file entity, so that every changed file is in both
    /// footprints.
    pub entities: Vec<String>,
    /// Files whose entity footprint came from the grammar.
    pub parsed_files: usize,
    /// Files that fell back to the whole-file entity.
    pub fallback_files: usize,
}

pub fn topic_footprint(idx: usize, rec: &Record, blobs: &mut BlobReader) -> Result<Topic> {
    let mut files = Vec::with_capacity(rec.theirs.len());
    let mut entities: Vec<String> = Vec::new();
    let (mut parsed, mut fallback) = (0, 0);
    for side in &rec.theirs {
        files.push(side.path.clone());
        let grammar = Language::from_path(&side.path).is_some()
            && !special_mode(&side.base_mode)
            && !special_mode(&side.side_mode)
            && side.status != "T";
        let mut found = Vec::new();
        if grammar {
            let old = match &side.base {
                Some(id) => blobs.read(id)?,
                None => None,
            };
            let new = match &side.side {
                Some(id) => blobs.read(id)?,
                None => None,
            };
            let readable =
                side.base.is_none() == old.is_none() && side.side.is_none() == new.is_none();
            let small = [&old, &new].iter().all(|v| {
                v.as_ref()
                    .is_none_or(|b| b.len() <= MAX_BYTES && !is_binary(b))
            });
            if readable && small {
                found = footprint_of_files(&side.path, old.as_deref(), new.as_deref())
                    .into_iter()
                    .map(|e| e.id)
                    .collect();
            }
        }
        if found.is_empty() {
            fallback += 1;
            entities.push(file_entity_id(&side.path));
        } else {
            parsed += 1;
            entities.extend(found);
        }
    }
    files.sort();
    files.dedup();
    entities.sort();
    entities.dedup();
    Ok(Topic {
        idx,
        merge: rec.merge.clone(),
        date: rec.date.clone(),
        git_clean: rec.git.clean,
        git_error: rec.git.error.is_some(),
        files,
        entities,
        parsed_files: parsed,
        fallback_files: fallback,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_picks_conflicts_and_a_stable_sample() {
        let plan = Plan {
            full: vec![Engine::Git],
            subset: vec![Engine::Weave],
            clean_rate: 0.1,
            seed: 5,
        };
        assert!(plan.picks("m", "a.c", true));
        let picked = (0..20_000)
            .filter(|i| plan.picks(&format!("m{i}"), "a.c", false))
            .count();
        assert!((1700..2300).contains(&picked), "{picked}");
        assert_eq!(plan.picks("m7", "x", false), plan.picks("m7", "x", false));
    }

    #[test]
    fn binary_follows_gits_rule() {
        assert!(is_binary(b"a\0b"));
        assert!(!is_binary(b"plain text\n"));
        let mut late = vec![b'a'; 9000];
        late[8500] = 0;
        assert!(!is_binary(&late));
    }
}
