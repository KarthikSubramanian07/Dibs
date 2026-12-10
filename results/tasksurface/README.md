# Does the task's own code explain the speedup gap?

**Verdict: fails** (by the rule fixed in [`prereg.json`](prereg.json) before the test ran).

> Replit gave 32 agents seven jobs on Git; by the code's own wiring it was about 1.2 jobs, and NumPy's seven jobs were about 1.0 by the same count, so how the code is wired does not explain why NumPy sped up 18.9x and Git only 1.29x.

Replit's optimisation benchmark reports that 32 Claude Opus 5.5 agents made NumPy 18.9x faster but Git only 1.29x faster. The hypothesis tested here: the gap comes from the tasks themselves. On NumPy the timed workloads would sit in separate parts of the code, so many agents could work without stepping on each other. On Git every workload would run through the same few diff functions. We measured that directly from the source each agent was allowed to edit, and the prediction was wrong at both ends.

![Pairwise overlap of workload footprints](overlap_heatmaps.svg)

![Published speedup against the measured surface](speedup_vs_surface.svg)

## The result in plain words

* **The two ends are swapped.** The predicted order of effective independent workloads was NumPy, SQLite, SQLGlot, Git. The measured order is Git, SQLite, SQLGlot, NumPy. The spectral and union definitions give the same order.
* **Git's seven workloads are about 1.2 independent jobs; NumPy's seven are about 1.0.** On NumPy, SQLite and SQLGlot, the code each workload can reach is almost the same code (mean pairwise Jaccard 0.935 to 0.996). Git's merge workload stands apart from its six diff workloads, which is why Git scores highest.
* **The headcount order matches the prediction, and that is not evidence for it.** Headcount (the largest team whose chance of any two agents editing the same function stays at or under one half) runs NumPy 46, SQLite 25, SQLGlot 17, Git 3. That is the same order, with the same rank correlation of 1.0, as the plain count of functions agents may edit (24,711, 6,985, 3,191, 100). Bigger code bases leave more room to spread edits out. That explanation does not need independent workloads at all.
* **The static measure is right for Git and too coarse for big Python code.** A runtime check, planned in the pre-registration, ran the workloads and recorded which functions executed. For Git, every function that ran had been predicted, and 74% to 88% of the predicted functions ran. For SQLGlot, only 17% to 35% of the predicted functions ran, and the workloads separated more: 1.59 jobs at runtime against 1.04 from static analysis. This does not rescue the prediction, because the verdict is decided on the measure that was registered. It does mean the static numbers for NumPy and SQLite, which have no runtime check, overstate how much their workloads share.

## Numbers

Pre-registered run (decides the verdict). Full static reach, k = 3 functions per edit, agents assigned to workloads uniformly at random.

| Task | Editable functions | Timed workloads | Footprint per workload | Effective workloads (Jaccard / spectral / union) | Collision chance per pair, q | Headcount at 50% | Published 32-agent speedup (Opus) |
|---|---:|---:|---:|---|---:|---:|---:|
| NumPy | 24,711 | 7 | 13,842 to 13,906 | 1.003 / 1.003 / 1.012 | 0.00065 | 46 | 18.92x |
| SQLite | 6,985 | 11 | 3,631 to 4,151 | 1.063 / 1.063 / 1.103 | 0.0023 | 25 | 1.52x |
| SQLGlot | 3,191 | 4 | 1,831 to 2,017 | 1.041 / 1.041 / 1.083 | 0.0047 | 17 | 1.38x |
| Git | 100 | 7 | 62 to 72 | 1.214 / 1.235 / 1.549 | 0.121 | 3 | 1.29x |

Rank correlation with the mean Claude 32-agent speedup ratio (the quantity the prediction was derived from), over four tasks:

| Measure | Spearman | Kendall |
|---|---:|---:|
| Effective workloads (primary) | -0.8 | -0.67 |
| Headcount at 50% | 1.0 | 1.0 |
| Editable functions (no workload information at all) | 1.0 | 1.0 |

The same correlations against 1 minus the fitted Amdahl contention (`results/model/fits.json`) are identical. Under a random order of four tasks, an exact match has probability 1/24 and NumPy first with Git last 2/24.

Sensitivity (all in [`measurements.json`](measurements.json) and [`prereg_run/measurements.json`](prereg_run/measurements.json)):

| Variant | NumPy | SQLite | SQLGlot | Git | Order |
|---|---:|---:|---:|---:|---|
| Effective workloads, reach cut at 3 calls (pre-registered secondary, hash seed 0) | 1.217 | 1.306 | 1.385 | 1.178 | SQLGlot, SQLite, NumPy, Git |
| The same after both corrections | 1.051 | 1.303 | 1.385 | 1.178 | SQLGlot, SQLite, NumPy, Git |
| SQLite with its correctness-only batch as a 12th workload | | 1.061 | | | unchanged |
| NumPy with one workload per listed operation (15) | 1.002 | | | | unchanged |
| Headcount with k = 1 / k = 10 | 139 / 14 | 74 / 7 | 52 / 5 | 10 / 1 | unchanged |
| Full reach after both corrections (below) | 1.004 | 1.063 | 1.041 | 1.214 | unchanged |

Runtime check (stand-in inputs, see Limits):

| Task | Footprint per workload, runtime | Static recall of what ran | Share of static footprint that ran | Effective workloads, runtime | q, runtime | Headcount, runtime |
|---|---:|---:|---:|---:|---:|---:|
| Git | 46 to 63 | 1.00 | 0.74 to 0.88 | 1.27 | 0.143 | 3 |
| SQLGlot | 375 to 741 | 0.83 to 0.93 | 0.17 to 0.35 | 1.59 | 0.0138 | 10 |

## Method

1. **Editable surface.** The files each task's `release.json` source policy lets the agent edit, walked over the upstream source pinned by sha256 ([`tasksurface/sources.py`](../../experiments/tasksurface/tasksurface/sources.py)). Functions are indexed with the dibs indexer (tree-sitter C and Python), plus small fallback extractors for C++, `.c.src` templates and Cython.
2. **Workloads and entry points.** The separately timed units of the pinned task at `optimbench-v1.0.0` (commit `c119e10`). Each workload's entry set is the surface functions named by the calls its protected driver makes inside the timed region ([`workloads.py`](../../experiments/tasksurface/tasksurface/workloads.py) cites the driver line for every name).
3. **Footprints.** A function reaches another when the other's name appears as an identifier in its body, after comments and strings are blanked; same-file definitions win. Tables, macros and module-level assignments are traversed but not counted. Git's fixed diff-algorithm and whitespace options prune the unchosen alternatives.
4. **Metrics** ([`metrics.py`](../../experiments/tasksurface/tasksurface/metrics.py)). Pairwise Jaccard; effective workloads W / (1 + (W - 1) mean J), plus the spectral participation ratio and union over mean; the exact hypergeometric chance that two agents' k-function edits meet; headcount from the closed form in `model/dibs_model/capacity.py` (a test checks the two agree).
5. **Verdict** ([`verdict.py`](../../experiments/tasksurface/tasksurface/verdict.py)). Holds if the effective-workload order equals the prediction exactly, partial if NumPy is first and Git last, fails otherwise; ties at three decimals do not count as matches.
6. **Runtime check** ([`dynamic.py`](../../experiments/tasksurface/tasksurface/dynamic.py)). Git built from the pinned source with clang source coverage, the seven workload commands run, executed means a positive coverage count. SQLGlot runs each family in a fresh interpreter under `sys.monitoring`.

## Corrections made after the run

Both are labelled post hoc, sit in their own commits, and change no full-reach number the verdict uses.

**Parse errors.** The pre-registered run showed a defect: tree-sitter-c recovers from C++ syntax in NumPy's vendored SIMD headers by reporting "functions" named `if`, `return`, `decltype` and so on, which then link to everything. Commit `95a7434` drops C-family units with reserved-word or empty names (760 in NumPy, 36 in SQLite). The pre-registered code and its output are kept in commit `3059a79` and [`prereg_run/`](prereg_run/); the verdict is taken from them. After the correction nothing material moves (NumPy 1.004 effective workloads, headcount 44), and the verdict is still fails.

**Depth-limited reach.** Re-running showed that the depth-3 secondary changed slightly from run to run. The pre-registered search kept the first depth it reached for each function, and which path comes first depends on Python's set order, which varies with the hash seed. Commit `58ec563` uses the true shortest depth (a test pins it). Full reach never depended on order. `reproduce.sh` runs the pre-registered code with `PYTHONHASHSEED=0` so its depth-3 numbers repeat; with other seeds they move by up to about 0.03 (NumPy 1.244 in the first run, 1.217 with seed 0).

Also outside the pre-registration: the runtime check's input choices (below), and the figures' visual design.

## Reproduce

```sh
experiments/tasksurface/reproduce.sh
```

One command, about five minutes on a laptop, standard-library Python only. It downloads the pinned benchmark and sources into `$TASKSURFACE_CACHE` (default `~/.cache/dibs-tasksurface`) and checks every sha256, re-runs the pre-registered code from commit `3059a79` after checking it against the hashes recorded in `prereg.json`, re-runs the corrected code, builds a coverage copy of Git and runs both runtime checks, then writes `summary.json`, the two figures, and runs the tests. `SKIP_DYNAMIC=1` skips the Git build and the runtime checks. Peak memory is about 400 MB. Footprint files (`footprints/`, up to 29 MB for NumPy) are regenerated and not committed. Two consecutive full runs gave identical files apart from the elapsed-time fields.

Individual steps, from `experiments/tasksurface`:

```sh
python3 -m tasksurface.run [--tasks git,numpy,sqlite,sqlglot] [--out DIR]
python3 -m tasksurface.dynamic git --git-build DIR
python3 -m tasksurface.dynamic sqlglot
python3 -m tasksurface.verdict
python3 -m tasksurface.figures
python3 -m unittest discover -s tests
```

## Limits

* **Name-based reach over-approximates, badly on large code.** It links every same-named definition and every branch. On SQLGlot only a fifth to a third of the static footprint ran. NumPy and SQLite have no runtime check: a coverage build of either was outside this experiment's time and machine budget. Their effective-workload numbers are upper bounds on sharing, and the true values could be well above 1.
* **It also misses calls.** Operator methods (`__eq__`, `__hash__`) and methods looked up by computed name (SQLGlot's `<name>_sql` generator dispatch) are invisible to it. That is why static recall on SQLGlot is 0.83 to 0.93 and not 1.
* **Stand-in inputs for the runtime check.** Git's timed histories are fetched at build time, so Git ran on this repository's own history (235 commits, 40 file-version triples for `merge-file`). SQLGlot's optimizer, lineage and diff inputs are held out, so those families ran on the TPC-H queries and schema that ship with SQLGlot. The transpile family used the task's first 80 public BigQuery inputs.
* **Workload counts.** The pinned task times 7 NumPy and 11 SQLite workloads; the article reports 13 and 12. Neither the 13 nor the 12 can be read from the pinned code. The sensitivity rows above show the result does not depend on it.
* **A collision model is a caricature of optimisation work.** Agents are modelled as editing k functions drawn uniformly from what their workload reaches. Real speedups often come from a few hot functions or from new code, and two agents can touch one function without conflict.
* **Four tasks, one published run per point.** No ordering of four points is strong evidence either way.

## Three objections a sceptic would raise

1. **"You measured your instrument, not the code bases."** Static name-based reach spreads over almost the whole surface once a code base is large and uses dynamic dispatch. NumPy at 1.00 may say more about the graph than about NumPy. This objection is fair. The runtime check supports it for SQLGlot and was not done for NumPy or SQLite. The answer is narrower than a rebuttal: the registered measure fails, and no measure was registered that would have passed. A runtime footprint of NumPy's seven workloads is the experiment that would settle it.
2. **"Reachable is not editable."** An agent speeding up `np.quantile` edits the partition and quantile code, not the 13,000 functions that code can reach. Overlap of reach sets says little about overlap of the edits that matter. A better test would weight functions by how often each workload runs them, or use the diffs the agents actually wrote. Neither is public.
3. **"The headcount match is the real finding, and you are throwing it away."** Headcount ranks the four tasks exactly as the speedups do. But it ranks them exactly as the raw count of editable functions does too, so with four points it cannot tell "independent workloads" from "a bigger code base with more to optimise". NumPy's solo speedup (3.66x for one Opus agent, against 1.0x to 1.3x elsewhere) already says the NumPy task had more easy room before any parallelism. Separating those explanations needs more tasks, not a better fit to these four.

## Files

| File | What it holds |
|---|---|
| [`prereg.json`](prereg.json) | Hypothesis, definitions, prediction, verdict rules, code hashes; committed and pushed before the run |
| [`prereg_run/measurements.json`](prereg_run/measurements.json) | Output of the pre-registered code (decides the verdict) |
| [`measurements.json`](measurements.json) | Output after the correction |
| [`dynamic_git.json`](dynamic_git.json), [`dynamic_sqlglot.json`](dynamic_sqlglot.json) | Runtime footprints and their agreement with the static ones |
| [`summary.json`](summary.json) | Verdict, one-line summary, per-task table, correlations, assumptions |
| [`overlap_heatmaps.svg`](overlap_heatmaps.svg), [`speedup_vs_surface.svg`](speedup_vs_surface.svg) | The two figures |
