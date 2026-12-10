//! Turning replayed merges and topic footprints into the numbers of the
//! report.

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;

use crate::collide::{self, Bootstrap, Interner, Point, RandomPairs};
use crate::engines::{Engine, Status};
use crate::replay::{MergeReplay, Topic};
use crate::util::{Timing, round6, timing};

/// How many example cases of each kind the report lists.
const EXAMPLES: usize = 40;

#[derive(Clone, Debug, Default, Serialize)]
pub struct EngineStats {
    pub calls: usize,
    pub clean: usize,
    pub conflict: usize,
    pub error: usize,
    pub timeout: usize,
    /// Clean calls where the merge commit has a file to compare with.
    pub clean_with_result: usize,
    /// Of those: byte equal to what the maintainer committed.
    pub clean_equal: usize,
    /// Of those: equal once whitespace is ignored.
    pub clean_ws_equal: usize,
    /// Of those: different from the commit even ignoring whitespace.
    pub clean_differs: usize,
    /// Wall time of every call. External engines include process start.
    pub time: Timing,
    /// Compared with `git merge-file` on the same file in this run.
    pub vs_git: VsGit,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct VsGit {
    /// Git merged cleanly, this engine reported a conflict.
    pub git_clean_this_conflict: usize,
    /// Git conflicted, this engine merged cleanly.
    pub git_conflict_this_clean: usize,
    /// ... and the clean result is byte equal to the commit.
    pub git_conflict_this_clean_equal: usize,
    /// ... equal ignoring whitespace.
    pub git_conflict_this_clean_ws_equal: usize,
    /// ... and the clean result differs from the commit even ignoring
    /// whitespace: a clean merge that the maintainer did not accept as is.
    pub git_conflict_this_clean_differs: usize,
    /// Git's clean result equals the commit byte for byte, this engine is
    /// clean too but its result does not.
    pub git_equal_this_clean_not_equal: usize,
    /// Git's clean result equals the commit ignoring whitespace, this
    /// engine's clean result does not.
    pub git_ws_equal_this_clean_ws_differs: usize,
}

/// Outcomes of one engine on one set of files.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Counts {
    pub clean: usize,
    pub conflict: usize,
    pub error: usize,
    pub timeout: usize,
    pub clean_equal: usize,
    pub clean_ws_equal: usize,
    pub clean_differs: usize,
    pub clean_no_result: usize,
}

/// Files on which every engine of the run was called, so the engines can be
/// compared on exactly the same inputs.
#[derive(Clone, Debug, Default, Serialize)]
pub struct Stratum {
    pub files: usize,
    pub per_engine: BTreeMap<Engine, Counts>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct LangRow {
    pub files: usize,
    pub clean: BTreeMap<Engine, usize>,
    pub clean_ws_equal: BTreeMap<Engine, usize>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct MergeLevel {
    pub merges: usize,
    /// Merges where every both-changed file was replayed and every path git
    /// reported as conflicted is among them.
    pub complete: usize,
    pub complete_git_conflicted: usize,
    pub complete_git_clean: usize,
    /// Per engine: complete merges where it ran on every file, and how many
    /// of those git reported as conflicted. The slow engines run on a
    /// subset of files, so they are considered on fewer merges.
    pub considered: BTreeMap<Engine, usize>,
    pub considered_git_conflicted: BTreeMap<Engine, usize>,
    /// Per engine, over complete merges that git (the corpus verdict)
    /// reported as conflicted: every file clean, and every file clean and
    /// equal to the commit (ignoring whitespace).
    pub resolved_git_conflicted: BTreeMap<Engine, usize>,
    pub resolved_git_conflicted_ws_equal: BTreeMap<Engine, usize>,
    /// Per engine, over complete merges that git reported as clean: some
    /// file conflicted.
    pub conflicted_where_git_clean: BTreeMap<Engine, usize>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct EntityOverlap {
    /// Replayed files with a grammar.
    pub grammar_files: usize,
    /// Of those, the two sides' entity footprints share an entity.
    pub overlap: usize,
    /// Grammar files where `git merge-file` conflicted.
    pub git_conflict: usize,
    pub git_conflict_with_overlap: usize,
    /// Git conflicted although the sides changed disjoint entities.
    pub git_conflict_without_overlap: usize,
    /// ... and dibs merged those cleanly.
    pub git_conflict_without_overlap_dibs_clean: usize,
    /// Git merged cleanly although the sides changed a common entity.
    pub git_clean_with_overlap: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct Example {
    pub merge: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Examples {
    /// Git clean, dibs conflict.
    pub dibs_conflict_git_clean: Vec<Example>,
    /// Dibs clean but its result differs from the commit (ignoring
    /// whitespace) where git's clean result did not.
    pub dibs_differs_git_matches: Vec<Example>,
    /// Git conflict, dibs clean and equal to the commit ignoring
    /// whitespace.
    pub dibs_resolved_git_conflict: Vec<Example>,
    /// Git conflict, dibs clean but different from the commit.
    pub dibs_clean_differs_git_conflict: Vec<Example>,
    /// Any engine error or timeout.
    pub errors: Vec<Example>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct EnginesReport {
    pub engines: Vec<Engine>,
    pub files_total: usize,
    pub files_replayed: usize,
    pub files_add_add: usize,
    pub files_skipped: BTreeMap<String, usize>,
    pub per_engine: BTreeMap<Engine, EngineStats>,
    /// `git merge-file` in this run against the corpus verdict of
    /// `git merge-tree` for the same path.
    pub git_agrees_with_corpus: usize,
    pub git_disagrees_with_corpus: usize,
    pub by_language: BTreeMap<String, LangRow>,
    /// Head to head on the same files: `git_conflict` holds every replayed
    /// file that git (the corpus verdict) reported as conflicted,
    /// `git_clean_sample` the seeded sample of the files git merged cleanly.
    pub common: BTreeMap<String, Stratum>,
    pub merges: MergeLevel,
    pub entity_overlap: EntityOverlap,
    pub examples: Examples,
}

fn push(list: &mut Vec<Example>, merge: &str, path: &str, note: Option<String>) {
    if list.len() < EXAMPLES {
        list.push(Example {
            merge: merge.to_string(),
            path: path.to_string(),
            note,
        });
    }
}

pub fn engines_report(merges: &[MergeReplay], engines: &[Engine]) -> EnginesReport {
    let mut r = EnginesReport {
        engines: engines.to_vec(),
        ..Default::default()
    };
    let mut times: HashMap<Engine, Vec<f64>> = HashMap::new();
    for e in engines {
        r.per_engine.insert(*e, EngineStats::default());
    }
    for m in merges {
        r.merges.merges += 1;
        let complete = m.files.iter().all(|f| f.skipped.is_none())
            && !m.files.is_empty()
            && m.uncovered_conflicts == 0
            && !m.git_error;
        if complete {
            r.merges.complete += 1;
            if m.git_clean {
                r.merges.complete_git_clean += 1;
            } else {
                r.merges.complete_git_conflicted += 1;
            }
            for &e in engines {
                // Only merges where this engine ran on every file count.
                if !m.files.iter().all(|f| f.calls.contains_key(&e)) {
                    continue;
                }
                *r.merges.considered.entry(e).or_default() += 1;
                let all_clean = m
                    .files
                    .iter()
                    .all(|f| f.calls.get(&e).is_some_and(|c| c.status == Status::Clean));
                let all_ws_equal = m
                    .files
                    .iter()
                    .all(|f| f.calls.get(&e).is_some_and(|c| c.eq_ws == Some(true)));
                if m.git_clean {
                    if !all_clean {
                        *r.merges.conflicted_where_git_clean.entry(e).or_default() += 1;
                    }
                } else {
                    *r.merges.considered_git_conflicted.entry(e).or_default() += 1;
                    if all_clean {
                        *r.merges.resolved_git_conflicted.entry(e).or_default() += 1;
                    }
                    if all_ws_equal {
                        *r.merges
                            .resolved_git_conflicted_ws_equal
                            .entry(e)
                            .or_default() += 1;
                    }
                }
            }
        }
        for f in &m.files {
            r.files_total += 1;
            if let Some(why) = &f.skipped {
                *r.files_skipped.entry(why.clone()).or_default() += 1;
                continue;
            }
            r.files_replayed += 1;
            r.files_add_add += usize::from(f.add_add);
            let git = f.calls.get(&Engine::Git);
            if let Some(g) = git {
                match g.status {
                    Status::Clean | Status::Conflict => {
                        if (g.status == Status::Conflict) == f.git_conflict {
                            r.git_agrees_with_corpus += 1;
                        } else {
                            r.git_disagrees_with_corpus += 1;
                        }
                    }
                    _ => {}
                }
            }
            if f.all_engines && engines.iter().all(|e| f.calls.contains_key(e)) {
                let key = if f.git_conflict {
                    "git_conflict"
                } else {
                    "git_clean_sample"
                };
                let st = r.common.entry(key.to_string()).or_default();
                st.files += 1;
                for (&e, c) in &f.calls {
                    let k = st.per_engine.entry(e).or_default();
                    match c.status {
                        Status::Clean => k.clean += 1,
                        Status::Conflict => k.conflict += 1,
                        Status::Error => k.error += 1,
                        Status::Timeout => k.timeout += 1,
                    }
                    match (c.status, c.eq, c.eq_ws) {
                        (Status::Clean, Some(eq), Some(ws)) => {
                            k.clean_equal += usize::from(eq);
                            k.clean_ws_equal += usize::from(ws);
                            k.clean_differs += usize::from(!ws);
                        }
                        (Status::Clean, _, _) => k.clean_no_result += 1,
                        _ => {}
                    }
                }
            }
            let lang = f.lang.clone().unwrap_or_else(|| "none".to_string());
            let row = r.by_language.entry(lang).or_default();
            row.files += 1;
            for (&e, c) in &f.calls {
                let s = r.per_engine.entry(e).or_default();
                s.calls += 1;
                times.entry(e).or_default().push(c.ms);
                match c.status {
                    Status::Clean => s.clean += 1,
                    Status::Conflict => s.conflict += 1,
                    Status::Error => s.error += 1,
                    Status::Timeout => s.timeout += 1,
                }
                if matches!(c.status, Status::Error | Status::Timeout) {
                    push(
                        &mut r.examples.errors,
                        &m.merge,
                        &f.path,
                        Some(format!("{} {:?}", e.name(), c.status).to_lowercase()),
                    );
                }
                if c.status == Status::Clean {
                    *row.clean.entry(e).or_default() += 1;
                    if c.eq_ws == Some(true) {
                        *row.clean_ws_equal.entry(e).or_default() += 1;
                    }
                }
                if let (Some(eq), Some(eq_ws)) = (c.eq, c.eq_ws) {
                    s.clean_with_result += 1;
                    s.clean_equal += usize::from(eq);
                    s.clean_ws_equal += usize::from(eq_ws);
                    s.clean_differs += usize::from(!eq_ws);
                }
                let Some(g) = git else { continue };
                let v = &mut s.vs_git;
                match (g.status, c.status) {
                    (Status::Clean, Status::Conflict) => v.git_clean_this_conflict += 1,
                    (Status::Conflict, Status::Clean) => {
                        v.git_conflict_this_clean += 1;
                        v.git_conflict_this_clean_equal += usize::from(c.eq == Some(true));
                        v.git_conflict_this_clean_ws_equal += usize::from(c.eq_ws == Some(true));
                        v.git_conflict_this_clean_differs += usize::from(c.eq_ws == Some(false));
                    }
                    (Status::Clean, Status::Clean) => {
                        v.git_equal_this_clean_not_equal +=
                            usize::from(g.eq == Some(true) && c.eq == Some(false));
                        v.git_ws_equal_this_clean_ws_differs +=
                            usize::from(g.eq_ws == Some(true) && c.eq_ws == Some(false));
                    }
                    _ => {}
                }
            }
            if let (Some(g), Some(d)) = (git, f.calls.get(&Engine::Dibs)) {
                let ex = &mut r.examples;
                match (g.status, d.status) {
                    (Status::Clean, Status::Conflict) => {
                        push(&mut ex.dibs_conflict_git_clean, &m.merge, &f.path, None)
                    }
                    (Status::Clean, Status::Clean)
                        if g.eq_ws == Some(true) && d.eq_ws == Some(false) =>
                    {
                        push(&mut ex.dibs_differs_git_matches, &m.merge, &f.path, None)
                    }
                    (Status::Conflict, Status::Clean) if d.eq_ws == Some(true) => {
                        push(&mut ex.dibs_resolved_git_conflict, &m.merge, &f.path, None)
                    }
                    (Status::Conflict, Status::Clean) if d.eq_ws == Some(false) => push(
                        &mut ex.dibs_clean_differs_git_conflict,
                        &m.merge,
                        &f.path,
                        None,
                    ),
                    _ => {}
                }
            }
            if let Some(overlap) = f.entity_overlap {
                let o = &mut r.entity_overlap;
                o.grammar_files += 1;
                o.overlap += usize::from(overlap);
                if let Some(g) = git {
                    if g.status == Status::Conflict {
                        o.git_conflict += 1;
                        if overlap {
                            o.git_conflict_with_overlap += 1;
                        } else {
                            o.git_conflict_without_overlap += 1;
                            if f.calls
                                .get(&Engine::Dibs)
                                .is_some_and(|d| d.status == Status::Clean)
                            {
                                o.git_conflict_without_overlap_dibs_clean += 1;
                            }
                        }
                    } else if g.status == Status::Clean && overlap {
                        o.git_clean_with_overlap += 1;
                    }
                }
            }
        }
    }
    for (e, t) in times {
        if let Some(s) = r.per_engine.get_mut(&e) {
            s.time = timing(&t);
        }
    }
    r
}

/// One granularity, in the shape the model loader reads, plus a few
/// derived numbers for people.
#[derive(Clone, Debug, Serialize)]
pub struct Grain {
    pub unit_touches: BTreeMap<String, u64>,
    pub footprint_sizes: BTreeMap<String, u64>,
    pub confidence: f64,
    pub collisions: Vec<Point>,
    pub units: usize,
    pub effective_units: f64,
    pub mean_footprint: f64,
    pub max_footprint: usize,
    /// Two topics next to each other on the mainline (the n = 2 point) and
    /// two topics drawn from anywhere in the history.
    pub pair_adjacent: Option<Point>,
    pub pair_random: Option<RandomPairs>,
}

fn grain(sets: &[Vec<u32>], names: &[String], boot: &Bootstrap, seed: u64) -> Grain {
    let mut touches = vec![0u64; names.len()];
    let mut sizes: BTreeMap<usize, u64> = BTreeMap::new();
    for s in sets {
        for &u in s {
            touches[u as usize] += 1;
        }
        *sizes.entry(s.len()).or_default() += 1;
    }
    let total: u64 = touches.iter().sum();
    let sum_sq: f64 = touches
        .iter()
        .map(|&t| (t as f64 / total as f64).powi(2))
        .sum();
    let collisions = collide::set_curve(sets, names.len(), boot);
    Grain {
        unit_touches: names
            .iter()
            .zip(&touches)
            .filter(|&(_, &t)| t > 0)
            .map(|(n, &t)| (n.clone(), t))
            .collect(),
        footprint_sizes: sizes.iter().map(|(s, c)| (s.to_string(), *c)).collect(),
        confidence: 0.95,
        pair_adjacent: collisions.iter().find(|p| p.n == 2).cloned(),
        pair_random: collide::random_pairs(sets, 200_000, seed),
        collisions,
        units: touches.iter().filter(|&&t| t > 0).count(),
        effective_units: round6(1.0 / sum_sq),
        mean_footprint: round6(total as f64 / sets.len() as f64),
        max_footprint: sizes.keys().last().copied().unwrap_or(0),
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Sensitivity {
    pub note: String,
    pub dropped_topics: usize,
    pub footprint_files_cutoff: usize,
    pub file: Vec<Point>,
    pub function: Vec<Point>,
}

#[derive(Clone, Debug, Serialize)]
pub struct CollideReport {
    pub topics_mainline: usize,
    pub topics: usize,
    pub skipped: BTreeMap<String, usize>,
    pub files_parsed_for_entities: usize,
    pub files_whole_file_entity: usize,
    pub bootstrap: Bootstrap,
    pub granularities: BTreeMap<String, Grain>,
    /// Windows that contain at least one merge that git reported as
    /// conflicted when merged into the mainline. Not a pairwise measure: it
    /// is what actually happened, the line-level analogue.
    pub git_conflict_windows: Vec<Point>,
    pub git_conflicted_topics: usize,
    pub sensitivity: Sensitivity,
    /// First and last merge date of the topics used.
    pub span: (String, String),
}

pub fn collide_report(topics: &[Topic], mainline: usize, boot: &Bootstrap) -> CollideReport {
    let mut skipped = BTreeMap::new();
    let used: Vec<&Topic> = topics
        .iter()
        .filter(|t| {
            if t.files.is_empty() {
                *skipped.entry("empty footprint".to_string()).or_default() += 1;
                return false;
            }
            if t.git_error {
                *skipped
                    .entry("git could not merge".to_string())
                    .or_default() += 1;
                return false;
            }
            true
        })
        .collect();
    let (mut files, mut functions) = (Interner::default(), Interner::default());
    let file_sets: Vec<Vec<u32>> = used.iter().map(|t| files.set(&t.files)).collect();
    let fn_sets: Vec<Vec<u32>> = used.iter().map(|t| functions.set(&t.entities)).collect();
    let flags: Vec<bool> = used.iter().map(|t| !t.git_clean).collect();
    let mut granularities = BTreeMap::new();
    granularities.insert(
        "file".to_string(),
        grain(&file_sets, &files.names, boot, boot.seed + 1),
    );
    granularities.insert(
        "function".to_string(),
        grain(&fn_sets, &functions.names, boot, boot.seed + 2),
    );

    // Sensitivity: drop the 1 % of topics with the most files changed.
    let mut sizes: Vec<usize> = file_sets.iter().map(Vec::len).collect();
    sizes.sort_unstable();
    let cutoff = sizes
        .get((sizes.len() as f64 * 0.99) as usize)
        .copied()
        .unwrap_or(usize::MAX);
    let keep: Vec<usize> = (0..file_sets.len())
        .filter(|&i| file_sets[i].len() <= cutoff)
        .collect();
    let pick = |sets: &[Vec<u32>]| keep.iter().map(|&i| sets[i].clone()).collect::<Vec<_>>();
    let sensitivity = Sensitivity {
        note: "Same curves without the 1 % of topics that change the most files. \
               Large topics (merges of maintenance branches, imported subtrees) \
               collide with almost everything."
            .to_string(),
        dropped_topics: file_sets.len() - keep.len(),
        footprint_files_cutoff: cutoff,
        file: collide::set_curve(&pick(&file_sets), files.names.len(), boot),
        function: collide::set_curve(&pick(&fn_sets), functions.names.len(), boot),
    };
    CollideReport {
        topics_mainline: mainline,
        topics: used.len(),
        skipped,
        files_parsed_for_entities: used.iter().map(|t| t.parsed_files).sum(),
        files_whole_file_entity: used.iter().map(|t| t.fallback_files).sum(),
        bootstrap: *boot,
        granularities,
        git_conflict_windows: collide::flag_curve(&flags, boot),
        git_conflicted_topics: flags.iter().filter(|&&f| f).count(),
        sensitivity,
        span: (
            used.first().map(|t| t.date.clone()).unwrap_or_default(),
            used.last().map(|t| t.date.clone()).unwrap_or_default(),
        ),
    }
}
