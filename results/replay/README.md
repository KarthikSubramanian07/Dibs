# Merge replay results

Real merges from a repository's history, replayed through four merge
engines, and the topics merged into its main line, checked for how often
they touch the same file or function. Every number here comes from the
files in this directory. The commands that made them are at the end.

| File | What it holds |
| --- | --- |
| `<repo>.json` | Full report for one repository: provenance, engine outcomes, collision curves, example cases. |
| `summary.json` | Compact version of all reports. It follows the model loader format `dibs-model/replay-input/v0` (`model/dibs_model/replay.py`) and adds engine tables for the web app. |
| `figures/` | SVG figures drawn by `experiments/replay/analysis/figures.py`. |

## git.git

Corpus: 21,544 two-parent merges reachable from `effcdde351a5` (37 octopus
merges left out by the extractor), extracted with git 2.54.0. 13,900 merges
have at least one file that both sides changed, 65,932 such files in all.

### What was replayed and what was not

| | Files |
| --- | ---: |
| Both sides changed the file | 65,932 |
| Replayed | 31,362 |
| Skipped: the merge has several merge bases | 33,329 |
| Skipped: deleted on one side | 978 |
| Skipped: symbolic link or submodule | 263 |

**The largest limit of this run.** Half of the both-changed files belong to
merges with several merge bases (883 of the corpus records have them) (criss-cross history: topic branches
that merged other topics or `maint` along the way, and `Sync with maint`
merges). The corpus stores the first base only,
while git merges against a virtual base built from all of them, so the
three inputs would not be the ones git merged. Those merges are left out of
the engine comparison entirely. Run with them in, `git merge-file`
disagreed with git's own verdict on 27 % of a 200-merge sample. With them
out it agrees on all 31,362 replayed files.

### Four engines on the same files

`git` is `git merge-file --diff-algorithm=histogram` (the algorithm
`git merge` uses). `mergiraf` is mergiraf 0.20.0 with its defaults. `weave`
is weave-driver 0.7.1 through its git driver contract. `dibs` is
`dibs_core::merge_files` in process. git and dibs ran on every replayed
file. Mergiraf and weave are slower, so they ran on every file git could not
merge and on a seeded 5 % sample of the rest (`--clean-rate 0.05`, chosen by
a hash of merge and path).

"Matches" means the clean result equals what the maintainer committed,
ignoring whitespace. Byte-equal counts are in `git.json`.

**Files git could not merge (3,211, every engine on every file):**

| Engine | Clean | Clean and matches the commit | Clean but different | Conflict | Error |
| --- | ---: | ---: | ---: | ---: | ---: |
| git | 0 | 0 | 0 | 3,211 | 0 |
| Mergiraf | 1,016 (31.6 %) | 813 (25.3 %) | 203 (6.3 %) | 2,195 | 0 |
| weave | 399 (12.4 %) | 275 (8.6 %) | 124 (3.9 %) | 2,790 | 22 |
| dibs | 218 (6.8 %) | 172 (5.4 %) | 46 (1.4 %) | 2,993 | 0 |

**Files git merged cleanly (seeded sample of 1,445, every engine):**

| Engine | Clean | Matches the commit | Clean but different | Conflict |
| --- | ---: | ---: | ---: | ---: |
| git | 1,445 | 1,442 | 3 | 0 |
| Mergiraf | 1,445 | 1,442 | 3 | 0 |
| weave | 1,391 | 1,374 | 17 | 54 (3.7 %) |
| dibs | 1,445 | 1,442 | 3 | 0 |

The three files every engine gets "wrong" are files the maintainer edited by
hand in a merge that had no conflict.

**dibs on all 31,362 replayed files, against git:**

- Losses: 7 files git merged cleanly and dibs reported a conflict (all
  listed in `git.json` under `examples.dibs_conflict_git_clean`). Six have
  no grammar (three `Makefile`, a Perl file, a shell test twice), where dibs
  does a plain line merge with its own diff and git's histogram diff lines
  up the hunks differently. The seventh is a C header.
  On 7 more files both were clean and git's result matched the commit while
  dibs's did not.
- Wins: 218 files git could not merge and dibs merged cleanly; 172 of them
  match the commit, 46 do not.

**On this history Mergiraf resolves far more real conflicts than dibs.**
dibs resolves 6.8 % of the files git could not merge, Mergiraf 31.6 %. The
reason is visible in the footprints: of the 1,662 conflicted files that have
a grammar, 1,492 (89.8 %) had both sides change the same function, struct
or macro. dibs merges entities and does not try to merge two edits inside
one function beyond what a line merge does, so those stay conflicts. Of the
170 conflicted files where the two sides changed different entities, dibs
merged 146 cleanly.

**Whole merges.** 1,877 merges that git reported as conflicted had every
file replayed. dibs merges every file of 99 of them cleanly (77 matching
the commit). Mergiraf and weave were considered only on the 583 such merges
where they ran on every file: Mergiraf resolves 171 (138 matching), weave
45 (34 matching).

**Time per call** (median, milliseconds): git 32.6, Mergiraf 82.1, weave
132.4, dibs 20.2. git, Mergiraf and weave include starting a process; dibs
runs in process. The machine was shared with other heavy jobs (load average
15 to 70 on 8 cores) during the run, so treat these as rough. dibs has a
long tail: p99 361 ms, max 1.6 s, on large C files.

### How often concurrent topics collide

A topic is the second parent of a merge on the first-parent chain: one
branch of work that landed in `master`. 15,885 topics from 2005-04-18 to
2026-12-10 (3 with an empty footprint left out). A window is N consecutive
topics, standing in for N pieces of work in flight at once. A window
collides when two of its topics changed the same file, or the same entity.
Entities come from the dibs grammars (C, Python, Rust, Go, JavaScript,
TypeScript). Files without a grammar, such as shell tests, documentation
and the Makefile, count as one whole-file entity: 108,907 of the 189,969
file changes in the topics fell back that way.

| N | Same file | Same function or entity | Git conflict in window |
| ---: | ---: | ---: | ---: |
| 2 | 9.2 % (8.5 to 9.9) | 6.7 % (6.1 to 7.3) | 23.2 % |
| 3 | 20.2 % | 15.0 % | 32.0 % |
| 4 | 31.1 % | 23.6 % | 39.6 % |
| 6 | 51.7 % | 40.3 % | 51.9 % |
| 8 | 67.8 % | 55.1 % | 61.7 % |
| 12 | 87.5 % | 76.7 % | 75.0 % |
| 16 | 96.1 % | 89.2 % | 83.4 % |
| 24 | 99.8 % | 98.4 % | 92.2 % |
| 32 | 100 % | 99.8 % | 96.2 % |

Intervals are 95 % moving-block bootstrap (1,000 replicates, blocks of
max(4N, 50) window positions, seed 20261210); all are in `git.json`.

What this says, and what it does not:

- **Function granularity cuts collisions, by less than one might hope.** For
  a pair of topics the chance of sharing a unit drops from 9.2 % to 6.7 %,
  about a quarter. At eight topics in flight it drops from 68 % to 55 %.
  Topics in git.git are large: 12.0 files and 36.7 entities on average,
  and the largest touches 3,534 files.
- **Neighbours collide more than strangers.** Two topics drawn from anywhere
  in the history share a file 4.5 % of the time and an entity 2.7 % of the
  time, half the rate of topics merged next to each other. Work in flight at
  the same time clusters on the same code.
- **The git column is a different measure.** It is the share of windows that
  contain a merge git could not complete against the main line. The
  conflict can be with work outside the window, which is why it is higher
  than the pairwise columns for small N.
- Without the 1 % of topics that change the most files (158 topics, more
  than 157 files each), the pair rates are 7.8 % and 5.6 %, and the
  function curve stays below the file curve by about the same margin
  (`collide.sensitivity`).
- Subtree merges (gitk, git-gui) use the paths of their own repository, so
  they only collide with each other. They are a small share of topics.

![Collision curves for git.git](figures/collisions_git.svg)
![Engines on the same files](figures/engines_git.svg)
![Neighbouring and random pairs](figures/pairs.svg)

## Reproduce

Build, then run the two halves and join them (paths as in this checkout;
the corpus comes from `experiments/replay`, see its README):

```sh
cargo build --release -p dibs-replay
B=target/release/dibs-replay
$B run --corpus corpus/git/merges.jsonl --git-dir corpus/git/work.git \
    --out corpus/git/parts/git.engines.json --checkpoint corpus/git/replay-checkpoint.jsonl \
    --calls corpus/git/replay-calls.jsonl --no-collide --workers 4
$B run --corpus corpus/git/merges.jsonl --git-dir corpus/git/work.git \
    --out corpus/git/parts/git.collide.json --no-engines --workers 2
$B combine --out results/replay/git.json \
    --engines corpus/git/parts/git.engines.json --collide corpus/git/parts/git.collide.json
$B summary --out results/replay/summary.json results/replay/*.json
uv run --project model python -m dibs_model.replay check results/replay/summary.json
uv run --project experiments/replay/analysis python experiments/replay/analysis/figures.py results/replay
```

The engine run was stopped once and resumed from its checkpoint (6,177 of
13,900 merges came from the first part) to move from 2 to 4 workers; the
report records this under `progress`. The binaries were built from
`crates/dibs-replay` as committed in 52acd16; `dibs-core` was unchanged
during the run. Per-merge call records (`replay-calls.jsonl`, 16 MB for
git.git) stay next to the corpus and are not committed.
