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
| **Model prediction** | What a fitted model says would happen. Not a measurement. |
| **Simulated** | Produced by a script with no model behind it. Every such file says so in its own fields. |

Anything not run yet says **in progress**. The blocks between
`numbers:` comments are written from the result files by
[`web/scripts/readme-numbers.ts`](../web/scripts/readme-numbers.ts) (run
`node scripts/readme-numbers.ts` from `web/`), which also writes the same
numbers into the README. Each block names its files and the commit that
last changed them.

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
**Status.** Large codebases still on samples are named in the file and left
out of the pooled numbers.

The per-repository collision curves are on the site's results page and in
[`summary.json`](../results/replay/fleet/summary.json). The pooled conflict
numbers are in [`conflicts.json`](../results/replay/fleet/conflicts.json),
whose interval resamples whole codebases, not merges:

<!-- numbers:fleet:begin -->
- **95.9% of real merge conflicts were two changes to the same function.** 73,931 of the 77,114 files Git could not merge, in languages dibs parses, across 113 codebases with every merge replayed (95% interval 94.5% to 97.2%, resampling codebases).
- **The cost:** Git merged 74.3% of same-function overlaps cleanly anyway (213,422 of 287,353). A claim would have held each of those up for nothing.
- **Merge engines on the files Git could not merge:** Mergiraf 26.0%, weave 16.8%, dibs 2.9% (of the 173,241 files the recorded merge left conflicted, each engine on every file). Cleaning up after the fact resolves a minority.
- **The corpus:** 1,176,290 two-parent merges extracted from 113 open source codebases (241 listed; 127 dropped, each with its reason in the summary; 1 failed).

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/replay/fleet/conflicts.json`](../results/replay/fleet/conflicts.json), [`results/replay/fleet/summary.json`](../results/replay/fleet/summary.json) as of commit `921fcfd`. Do not edit by hand.</sub>
<!-- numbers:fleet:end -->

## 5. The model

**Files.** [`results/model/summary.json`](../results/model/summary.json),
[`fits.json`](../results/model/fits.json),
[`prediction.json`](../results/model/prediction.json),
[`capacity.json`](../results/model/capacity.json), figures in
[`results/model/figures/`](../results/model/figures/). Written up in
[docs/MODEL.md](MODEL.md). **Command.** `cd model && uv run python -m
dibs_model.report` and `uv run python -m dibs_model.capacity`.

**Models fitted to the 96 published points** (least squares on log speedup):
Amdahl per curve, the Universal Scalability Law (USL) per curve, and a
joint collision model where the USL coherence term is a property of the
model times a property of the task. AIC: Amdahl -335.3, USL -325.7,
collision model -355.4 (lower is better), with 48, 72 and 57 parameters.
**Derived.**

**Held out.** Each fit is trained on the points at 1, 8 and 16 agents and
asked for 32 (`held_out_N32`). **Derived.**

<!-- numbers:model:begin -->
On the published Git task with Claude Opus 5.5, thirty-two agents cost 38.6 times what one did, for 1.01 times its speedup.

Each fit, trained on 1, 8 and 16 agents and asked for 32:

| Method | RMSE (log) | Median error | Worst error |
| --- | ---: | ---: | ---: |
| Amdahl, per curve | 0.176 | 4.0% | 84.8% |
| Universal Scalability Law, per curve | 0.155 | 6.1% | 38.3% |
| Collision model, joint | 0.136 | 4.1% | 38.3% |
| Carry the 16-agent result forward | **0.133** | 4.7% | 65.8% |

No fit beats the naive guess that thirty-two agents do what sixteen did.
By BIC the simpler Amdahl fit is preferred (-212.2 against -209.3); the collision model is kept because it splits the cost into a model part and a task part.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/model/summary.json`](../results/model/summary.json) as of commit `5b6d978`. Do not edit by hand.</sub>
<!-- numbers:model:end -->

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

<!-- numbers:tla:begin -->
14 TLC configurations, 6 of them protocols broken on purpose that must each fail the property they target: 14 of 14 showed what they must. The main configuration (3 agents, 3 functions, up to 2 landings) explored 955,818 distinct states. The bounds are small, and the model checks the protocol, not the Go code.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/tla/summary.json`](../results/tla/summary.json) as of commit `211853a`. Do not edit by hand.</sub>
<!-- numbers:tla:end -->

`simon check-trace` checks the same safety properties on recorded event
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

**Files.** [`results/collide/summary.json`](../results/collide/summary.json),
one row per cell, and [`results/collide/vs_prereg.json`](../results/collide/vs_prereg.json),
the verdict per prediction. Written up in
[`results/collide/README.md`](../results/collide/README.md). **Kind.**
Measured, one run per cell.

**Design** ([`experiments/collide/harness/README.md`](../experiments/collide/harness/README.md)):
N headless Claude Code agents, the same task, four arms: `none` (plain Git),
`claims` (dibs claims, plain merge), `gate` (the gate, no claims), `both`.

**Pre-registration** ([`results/model/prereg.json`](../results/model/prereg.json),
recorded 2026-12-10T09:38:19Z, before any real cell). Each prediction
states what would count against it, and `vs_prereg.json` applies those
rules mechanically.

<!-- numbers:collide:begin -->
Each cell is one run of Claude Sonnet agents on the same task. Wasted spend is what agents with nothing on the trunk at the end cost.

| Arm | Agents | Seed | Agents that landed | Spend wasted | Conflicts | Blocked, agent-seconds | Wall, s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Plain Git | 4 | 1 | 4 of 4 | 0.0% | 0 | 0.0 | 106 |
| Claims only | 4 | 1 | 3 of 4 | 23.5% | 1 | 101.7 | 135 |
| Gate only | 4 | 1 | 4 of 4 | 0.0% | 0 | 0.0 | 154 |
| Claims and the gate | 4 | 1 | 3 of 4 | 28.0% | 0 | 60.8 | 132 |
| Plain Git | 4 | 2 | 3 of 4 | 23.6% | 1 | 0.0 | 109 |
| Claims only | 4 | 2 | 3 of 4 | 35.8% | 1 | 39.4 | 116 |
| Gate only | 4 | 2 | 3 of 4 | 36.1% | 0 | 0.0 | 126 |
| Claims and the gate | 4 | 2 | 4 of 4 | 0.0% | 0 | 78.4 | 120 |
| Plain Git | 8 | 1 | 4 of 8 | 54.8% | 4 | 0.0 | 133 |
| Claims only | 8 | 1 | 6 of 8 | 29.4% | 0 | 366.0 | 174 |
| Gate only | 8 | 1 | 7 of 8 | 18.1% | 0 | 0.0 | 344 |
| Claims and the gate | 8 | 1 | 8 of 8 | 0.0% | 0 | 302.5 | 233 |

Against the predictions written down before the first cell ([`vs_prereg.json`](../results/collide/vs_prereg.json)): 2 held, 1 failed, 3 could not be decided.

**Its limits.** One run per cell: a direction, not a size. At four agents the result flips between seeds; run 2 repeats every cell. Claims cost waiting: the blocked column is time agents spent held up by a claim, and every run with claims took longer end to end than plain Git at the same size and seed. No cell made the code measurably faster: all 12 benchmark verdicts read "no difference shown". What dibs changed is whether paid work landed, not how good it was. The run found bugs in dibs and confounds in the harness; they are listed in [`results/collide/README.md`](../results/collide/README.md), and these cells ran before the fixes.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/collide/summary.json`](../results/collide/summary.json), [`results/collide/vs_prereg.json`](../results/collide/vs_prereg.json) as of commit `2bf7524`. Do not edit by hand.</sub>
<!-- numbers:collide:end -->

### Run 2

**Files.** [`results/collide/run2/summary.json`](../results/collide/run2/summary.json)
and its check against the plan,
[`results/collide/run2/vs_prereg.json`](../results/collide/run2/vs_prereg.json).

<!-- numbers:collide2:begin -->
Every arm ran 3 times at each team size, on one build, after the fixes that run 1 forced. The predictions were recorded at 2026-12-10T11:56:15Z, before the first cell ([`prereg_run2.json`](../results/collide/prereg_run2.json)), and the pre-registered verdict is "supported". Share of spend wasted: the mean over the runs, with the lowest and highest run. Wasted here is what an agent spent on attempts that were turned down, up to its next landing, plus what it spent after its last landing, so these shares are not comparable with run 1.

| Arm | 4 agents | 8 agents |
| --- | ---: | ---: |
| Plain Git | 39% (32% to 46%) | 48% (39% to 54%) |
| Claims only | 20% (16% to 27%) | 23% (20% to 25%) |
| Gate only | 44% (38% to 53%) | 48% (43% to 54%) |
| Claims and the gate | **20%** (13% to 25%) | **22%** (18% to 24%) |

At 8 agents the worst run with claims and the gate (24%) wasted less than the best run of plain Git (39%). No arm made the code faster: the mean measured speedup sits between 0.96x and 1.06x in every arm. 2 cells are left out, each with its reason in the file. One task and one model, at teams of four and eight; run 3 repeats it at sixteen.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/collide/run2/summary.json`](../results/collide/run2/summary.json) as of commit `c8c7543`. Do not edit by hand.</sub>
<!-- numbers:collide2:end -->

### Run 3

**Files.** [`results/collide/run3/summary.json`](../results/collide/run3/summary.json)
and its check against the plan,
[`results/collide/run3/vs_prereg.json`](../results/collide/run3/vs_prereg.json).
The plan is [`prereg_run3.json`](../results/collide/prereg_run3.json), amended
once after a pilot cell
([`prereg_run3_amendment1.json`](../results/collide/prereg_run3_amendment1.json)).
What to hold against it is in
[`results/collide/README.md`](../results/collide/README.md#run-3).

<!-- numbers:collide3:begin -->
Every arm ran 3 times at each team size, on one build, the same binaries as run 2. The predictions were recorded at 2026-12-11T01:25:23Z, before the first cell ([`prereg_run3.json`](../results/collide/prereg_run3.json)), and the pre-registered verdict is "supported". Share of spend wasted: the mean over the runs, with the lowest and highest run. Wasted here is what an agent spent on attempts that were turned down, up to its next landing, plus what it spent after its last landing, the same measure as run 2.

| Arm | 16 agents |
| --- | ---: |
| Plain Git | 57% (55% to 61%) |
| Claims only | 16% (13% to 19%) |
| Gate only | 72% (64% to 83%) |
| Claims and the gate | **23%** (18% to 28%) |

At 16 agents the worst run with claims and the gate (28%) wasted less than the best run of plain Git (55%). No arm made the code faster: the mean measured speedup sits between 0.93x and 1.01x in every arm. One task and one model. The harness passes each agent its prompt on standard input here, the one change from run 2, so one agent cannot end the others by name.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/collide/run3/summary.json`](../results/collide/run3/summary.json). Do not edit by hand.</sub>
<!-- numbers:collide3:end -->

## 8b. Task structure against the published speedups

**Files.** [`results/tasksurface/summary.json`](../results/tasksurface/summary.json)
and the plan it was held to,
[`results/tasksurface/prereg.json`](../results/tasksurface/prereg.json).
Written up in [`results/tasksurface/README.md`](../results/tasksurface/README.md).
**Kind.** Measured on the code, against a preregistered prediction.

<!-- numbers:tasksurface:begin -->
The pre-registered test fails. The prediction was that the task where agents sped up most (NumPy) would have the most independent workloads and Git the fewest. Measured on the code, the two ends are swapped: Git comes first and NumPy last (Spearman -0.8 against the speedups). Git's seven workloads are about 1.2 independent jobs, and every other task's workloads share almost all of their reachable code (1.00 to 1.06 jobs). The headcount ordering does match the prediction, but only because the bigger code bases give each agent more functions to spread edits over; that is a size effect, not workload independence. A runtime check confirms the static picture for Git and shows it overstates sharing for SQLGlot (1.59 jobs at runtime against 1.04 statically), so the static measure is too coarse for large code bases; it does not rescue the prediction for the order it was registered on.

| Task | Functions agents can edit | Team it holds at even odds | Published speedup, 32 agents |
| --- | ---: | ---: | ---: |
| NumPy | 24,292 (24,711 preregistered) | 44 (46 preregistered) | 18.92x |
| SQLite | 6,985 | 25 | 1.52x |
| SQLGlot | 3,191 | 17 | 1.38x |
| Git | 100 | 3 | 1.29x |

Figures after the correction made once the run was over, with the preregistered figure beside each one that moved. The file reports the correction beside the preregistered run, never instead of it.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/tasksurface/summary.json`](../results/tasksurface/summary.json), [`results/tasksurface/prereg.json`](../results/tasksurface/prereg.json) as of commit `afc2424`. Do not edit by hand.</sub>
<!-- numbers:tasksurface:end -->

## 9. What the web app shows

- The two runs in [`web/public/data/runs/`](../web/public/data/runs/) are
  **simulated** by `pnpm simulate` with a fixed seed, and labeled so.
- The live app and recorded house runs use **scripted** bots, labeled with
  `"scripted": true` in every event and the model name `scripted house bot
  (no model)`. Their receipts cost $0.00 because scripts spend no tokens;
  the page says so beside each one.
- The site reads the result files above when it is built. A result whose
  file does not exist is not shown, and no number stands in for it.
