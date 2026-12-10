# Results

Every number on this page is copied from a file in this repository, and
each section names that file and the command that wrote it. When a file and
this page disagree, the file is right and this page has a bug.

Five kinds of number, kept apart:

| Kind | Meaning |
| --- | --- |
| **Published** | Measured by someone else and copied here, with the source. Not measured by this project. |
| **Measured** | This project ran it, and the file records the command, the commit and the date. |
| **Derived** | Arithmetic, a fit or a closed form applied to published or measured numbers. |
| **Model prediction** | What a fitted law says would happen. Not a measurement. |
| **Simulated** | Produced by a script with no model behind it. Every such file says so in its own fields. |

Anything not run yet says **in progress**. The list of numbers to refresh
when those runs land is in a comment at the bottom of this file.

## 1. The published baseline

**Source.** Replit Frontier, ["Throwing Headcount at the
Problem"](https://frontier.replit.com/throwing-headcount-at-the-problem/),
2026-11-19. The 96 points (4 tasks, 6 models, team sizes 1, 8, 16 and 32,
one run per point) are in
[`model/data/frontier_headcount.csv`](../model/data/frontier_headcount.csv).
`dibs_model.report` re-fetches the article's chart data and compares all 192
values (speedup and cost); the last check matched every one
(`provenance.source_check` in
[`results/model/summary.json`](../results/model/summary.json)).

**Quantity.** The median, over the task's workloads, of the speedup of the
agents' optimized code over the original. Cost in US dollars. It is a
speedup of the artifact, not a rate of work.

The Git task ("History change summary, 7 Intel workloads"), Claude Opus 5.5:

| Agents | Median speedup | Cost |
| ---: | ---: | ---: |
| 1 | 1.269x | $5.25 |
| 8 | 1.298x | $67.63 |
| 16 | 1.321x | $122.93 |
| 32 | 1.287x | $202.75 |

Derived from those (`cost` in `summary.json`): solo costs $19.51 per unit
of speedup gained (`cost / (S - 1)`), 32 agents $705. The team added 1.4%
of speedup over solo for 38.6 times the cost, $10,744 per extra unit.

## 2. Merge replay on git.git

**Files.** [`results/replay/git.json`](../results/replay/git.json), written
up in [`results/replay/README.md`](../results/replay/README.md).
**Command.** The `Reproduce` section of that README (`dibs-replay run`, then
`dibs-replay combine`). **Kind.** Measured.

**Definitions.**

- **Corpus.** Every two-parent merge reachable from git.git commit
  `effcdde351a5`: 21,544 merges, of which 13,900 have at least one file both
  sides changed, 65,932 such files in all.
- **Replayed.** 31,362 of those files. Skipped: 33,329 in merges with
  several merge bases (the corpus keeps only the first base, so the inputs
  would not be the ones Git merged), 978 deleted on one side, 263 symbolic
  links or submodules. On every replayed file `git merge-file` agrees with
  the verdict Git gave the real merge.
- **Engines.** `git` is `git merge-file --diff-algorithm=histogram`.
  `mergiraf` is Mergiraf 0.20.0 with defaults. `weave` is weave-driver 0.7.1.
  `dibs` is `dibs_core::merge_files`. Git and dibs ran on every replayed file;
  Mergiraf and weave on every file Git could not merge plus a seeded 5%
  sample of the rest.
- **Clean.** The engine wrote a file with no conflict markers.
- **Matches.** The clean file equals what the maintainer committed once
  whitespace is ignored.
- **Clean but different.** Clean and not equal. It may be a wrong merge, or
  a different valid one, or the maintainer may have edited the merge by
  hand. The numbers cannot tell these apart.

**Files Git could not merge (3,211; every engine on every file):**

| Engine | Clean | Matches | Clean but different | Conflict | Error |
| --- | ---: | ---: | ---: | ---: | ---: |
| git | 0 | 0 | 0 | 3,211 | 0 |
| Mergiraf | 1,016 (31.6%) | 813 (25.3%) | 203 (6.3%) | 2,195 | 0 |
| weave | 399 (12.4%) | 275 (8.6%) | 124 (3.9%) | 2,790 | 22 |
| dibs | 218 (6.8%) | 172 (5.4%) | 46 (1.4%) | 2,993 | 0 |

**Files Git merged cleanly (seeded sample of 1,445):** Git, Mergiraf and
dibs are clean on all 1,445 and match on 1,442. weave conflicts on 54
(3.7%).

**dibs against Git on all 31,362 files** (`engines.per_engine.dibs.vs_git`):
7 files Git merged cleanly and dibs did not (six have no grammar, so dibs
falls back to its own line merge; one is a C header), and 218 the other
way round.

**Why dibs resolves so few** (`engines.entity_overlap`): of the 1,662
conflicted files that have a grammar, 1,492 (89.8%) had both sides change
the same function, struct or macro. dibs does not merge two edits inside
one entity beyond what a line merge does. Of the 170 where the sides changed
different entities, dibs merged 146 cleanly. Claims exist to prevent the
first case, not to merge it.

**Whole merges.** Of 1,877 merges Git reported as conflicted with every
file replayed, dibs makes every file clean in 99 (77 matching). Mergiraf and
weave are counted only on the 583 such merges where they ran on every file:
171 (138 matching) and 45 (34 matching).

**Time per call** (median): git 32.6 ms, Mergiraf 82.1 ms, weave 132.4 ms,
dibs 20.2 ms (p99 361 ms). The first three include starting a process; dibs
runs in process. The machine was shared and heavily loaded.

## 3. How often concurrent work collides

**File.** [`results/replay/git.json`](../results/replay/git.json), field
`collide`. **Kind.** Measured.

**Definitions.**

- **Topic.** The second parent of a merge on the first-parent chain: one
  line of work that landed in `master`. 15,885 topics, 2005 to 2026.
- **Window of N.** N consecutive topics on the mainline, standing in for N
  pieces of work in flight at once.
- **Collides, same file.** Two topics in the window changed the same file.
- **Collides, same function.** Two topics changed the same entity. Entities
  come from the dibs grammars; a file without a grammar (shell tests,
  documentation, the Makefile) counts as one whole-file entity, which makes
  this column an upper bound. 108,907 of 189,969 file changes fell back
  that way.
- **Intervals.** 95% moving-block bootstrap, 1,000 replicates, seed
  20261210.

| N | Same file | Same function |
| ---: | ---: | ---: |
| 2 | 9.2% (8.5 to 9.9) | 6.7% (6.1 to 7.3) |
| 4 | 31.1% | 23.6% |
| 8 | 67.8% | 55.1% |
| 16 | 96.1% | 89.2% |
| 32 | 100% | 99.8% |

Two topics drawn from anywhere in the history share a file 4.5% of the time
and an entity 2.7%: neighbours collide about twice as often as strangers.

redis and numpy, same method ([`redis.json`](../results/replay/redis.json),
[`numpy.json`](../results/replay/numpy.json)): pair of neighbours, same file
against same function, 18.5% against 7.8% on redis and 8.5% against 5.7% on
numpy.

## 4. The replay fleet

**Files.** [`results/replay/fleet/`](../results/replay/fleet/README.md),
one JSON per repository, plus `summary.json` and `headcount.json`.
**Command.** `gh workflow run replay-fleet.yml`, then
`python3 experiments/replay/fleet/collect.py --run <id>`
([how](../experiments/replay/fleet/README.md)). Every row names the GitHub
Actions run that produced it. **Kind.** Measured, on seeded samples.
**Status.** Partly in progress: the file is regenerated as runs finish.

As of the committed file:

- 211 repositories in the list. 19 replayed. 125 dropped for having fewer
  than 500 two-parent merges in their history (a project that lands by
  rebasing or squashing leaves little concurrent work for a replay to
  find). 66 counted but not yet replayed. 1 failed (an empty repository).
- 256,616 two-parent merges extracted and given Git's verdict; 15,743
  (6.13%) conflicted under Git.
- 27,819 merges replayed through the four engines, holding 16,306 files Git
  reported as conflicted. Clean on those files (and matching the
  maintainer): Mergiraf 4,323 (2,738), weave 2,286 (1,625), dibs 468
  (326), Git 2 (2). The ordering is the same as on git.git alone.
- Pair of neighbours touching the same file, median over the 19
  repositories: 10.9% (range 2.9% to 100%); same function 9.0%. At 8 in
  flight: 81.7% and 73.9%. Each repository is its own population; the
  medians are not pooled.
- kubernetes is the only row built on part of its history (marked
  `sample`). sqlite is an outlier: every pair of neighbouring merges
  shares a file (100%), and Git reports 76.8% of its merges as conflicted.
  This page does not explain why; the per-repository file has the raw
  counts.

## 5. The model

**Files.** [`results/model/summary.json`](../results/model/summary.json),
[`fits.json`](../results/model/fits.json),
[`prediction.json`](../results/model/prediction.json),
[`capacity.json`](../results/model/capacity.json), figures in
[`results/model/figures/`](../results/model/figures/). Written up in
[docs/MODEL.md](MODEL.md). **Command.** `cd model && uv run python -m
dibs_model.report` and `uv run python -m dibs_model.capacity`.

**Laws fitted to the 96 published points** (least squares on log speedup):
Amdahl per curve, the Universal Scalability Law (USL) per curve, and a
joint "collision law" where the USL coherence term is a property of the
model times a property of the task. AIC: Amdahl -335.3, USL -325.7,
collision law -355.4 (lower is better), with 48, 72 and 57 parameters.
**Derived.**

**Held out.** Each law is fitted to the points at 1, 8 and 16 agents and
asked for 32 (`held_out_N32`). **Derived.**

| Method | RMSE (log) | Median error | Worst error |
| --- | ---: | ---: | ---: |
| Amdahl | 0.176 | 4.0% | 84.8% |
| USL, per curve | 0.155 | 6.1% | 38.3% |
| Collision law, joint | 0.136 | 4.1% | 38.3% |
| Carry S(16) forward | **0.133** | 4.7% | 65.8% |

No law beats the naive guess that 32 agents do what 16 did. With three
training points per curve there is nothing left to learn from.

**Identification** (`identification`): the coherence term is pinned down
for 2 of 24 curves and bounded only from above for the other 22. For 18 of
24 curves the data cannot rule out a team that adds nothing.

**Prediction.** If ownership is by function instead of by file, the
pair collision probability on Git falls by the measured factor 0.73
(6.74% against 9.24%), and under the cautious reading the Git task with Opus at 32
agents moves from 1.29x (1.17 to 1.37) to 1.30x (1.21 to 1.38). **Model
prediction.** In plain words: on this task, claims would not make the team
faster, because most of the flatness is a task with little to divide.

**Agent capacity** (`capacity.json`): the largest team for which the chance
that some two agents share a unit stays at or below 50%. git.git: 4 at file
level, 4 to 5 at function level; at 10%, 2 and 2. **Derived**, from the
measured pair overlap with a closed form that treats pairs as independent,
which makes it a lower bound. Fleet repositories in
[`headcount.json`](../results/replay/fleet/headcount.json).

## 6. The protocol, model checked

**File.** [`results/tla/summary.json`](../results/tla/summary.json),
written up in [`spec/tla/README.md`](../spec/tla/README.md). **Command.**
`TLC_WORKERS=3 TLC_HEAP_MB=2048 spec/tla/run.sh && python3
spec/tla/summarize.py`. **Kind.** Measured, within bounds.

14 configurations: 5 correct models that must show no error, 1 witness that
must print a healthy run, 8 broken models that must each break exactly the
property they target. All 14 showed what they must. The main configuration
(`Dibs`: 3 agents, 3 entities, up to 2 landings) explored 955,818 distinct
states. The bounds are small. The model checks the protocol, not the Go
code; `simon check-trace` checks the same four properties on recorded event
logs.

## 7. The benchmark judge

**Files.** [`results/bench/48496115771.json`](../results/bench/48496115771.json)
and [`results/bench/48495396126.json`](../results/bench/48495396126.json),
written up in [`experiments/bench/README.md`](../experiments/bench/README.md).
**Command.** `gh workflow run bench-judge.yml -f ref=main -f
candidate=baseline -f mode=provisional`, then
`experiments/bench/fetch-result.sh <run id>`. **Kind.** Measured.

- The OptimizationBench judge (release `optimbench-v1.0.0`) refused to
  start on a free 4-CPU GitHub runner: "Provisional scoring requires at
  least eight available logical CPUs". Status `invalid run`,
  `claimable: false`.
- The task's own public check (rebuild, compare seven public outputs, run
  the upstream suites) passed on the smoke candidate `smoke-sizeof`, a
  pipeline proof that changes no speed: 331 of 334 upstream tests
  succeeded, 2 broken, 0 failed.
- **No number from this pipeline is an OptimizationBench score, and none
  is claimable.** A run inside an 8-vCPU virtual machine on the same runner
  is supported by the workflow; its timings would be diagnostic only.

## 8. Live agents: plain Git against dibs

**Status: in progress.** No result file yet. When cells finish they are
exported to `results/collide/` by `collide.export`, and
`collide.vs_prereg` writes `results/collide/vs_prereg.json` with a verdict
per prediction: held, failed or inconclusive.

**Design** ([`experiments/collide/harness/README.md`](../experiments/collide/harness/README.md)):
N headless Claude Code agents, the same task on worktrees of Git's `xdiff`
library, four arms: `none` (plain Git), `claims` (dibs claims, plain merge),
`gate` (the gate, no claims), `both`. N = 4 and 8, one seed per cell.

**Pre-registration** ([`results/model/prereg.json`](../results/model/prereg.json),
recorded 2026-12-10T09:38:19Z, before any real cell): conflicts at N = 8
about 1.1 to 2.6 in `none` and at most 1 with claims; no broken trunk in
the gate arms by construction; wasted spend lowest in `both`. Each
prediction states what would count against it. **Model prediction.**

The dry run (scripted agents, no model calls) exercises the pipeline, and
its numbers are simulated.

## 9. What the web app shows

- The two runs in [`web/public/data/runs/`](../web/public/data/runs/) are
  **simulated** by `pnpm simulate` with a fixed seed.
- The live app and recorded house runs use **scripted** bots, labeled with
  `"scripted": true` in every event and the model name `scripted house bot
  (no model)`.
- The `/results` view reads the files above and shows a "not run yet" card
  for each result that does not exist.

<!--
Numbers to refresh when results land. Each is in README.md and this file.

1. Live agents (section 8): results/collide/summary.json and
   results/collide/vs_prereg.json. Replace "in progress" in the README
   results table row "Live agents" and in section 8 with the verdict per
   prediction (held, failed, inconclusive), conflicts per arm at N = 4 and
   8, wasted spend share per arm, blocked time. If the claims arms do not
   cut wasted spend, say so in the README's "Read plainly" paragraph.
2. Replay fleet: results/replay/fleet/README.md, sections Totals and
   "Spread across repositories". Update the README row "Same across 19
   repositories" (count and medians), the row "Replay fleet: 66 more
   repositories counted", the "256,616 real merges from 19 public
   repositories" sentence in the README intro, and section 4 here.
3. Model: if results/model/summary.json is regenerated, re-copy
   held_out_N32 (the carry-forward row) and the AIC values in section 5,
   and prediction.json if the replay input changes.
4. Benchmark: any new results/bench/<run id>.json. Keep the label; never
   quote a timing from a non-reference host as a score.
5. TLA+: results/tla/summary.json if the spec changes.
-->
