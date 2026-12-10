# Replay fleet

One laptop replayed the merge history of git.git. The fleet does the same for
many public repositories at once on GitHub Actions runners, one job per
repository, so every number it reports can be traced to a workflow run.

```
.github/workflows/replay-fleet.yml   the workflow (manual dispatch)
experiments/replay/fleet/repos.txt   the default repository list
experiments/replay/fleet/run-repo.sh one repository: clone, count, extract, replay, curves
experiments/replay/fleet/collect.py  gathers the artifacts of runs into results/replay/fleet/
results/replay/fleet/                per-repository JSON, summary.json, README.md
```

## Running it

```sh
gh workflow run replay-fleet.yml                                  # default list
gh workflow run replay-fleet.yml -f repos="redis/redis etcd-io/etcd" \
  -f max_merges=400 -f engine_sample=100                          # a small trial
gh workflow run replay-fleet.yml -f mode=count                    # counts only
python3 experiments/replay/fleet/collect.py --run <run id>        # into results/
python3 experiments/replay/fleet/collect.py --run <id> --run <id> # merge runs
```

`collect.py` uses only the Python standard library and the GitHub CLI. With
several `--run` it keeps, for each repository, the most complete result, and
the later run when two are equally complete.

## What one job does

The workflow has three jobs.

1. **build tools and plan.** Builds the corpus extractor (Go) and
   `dibs-replay` (Rust, release) from one commit of this repository: the run's
   own commit, or `tools_ref` when given. Downloads mergiraf 0.20.0 and
   weave-driver 0.7.1 from their releases and checks them against SHA-256 sums
   written in the workflow. Turns the repository list into the matrix.
2. **one job per repository** (`run-repo.sh`), at most 20 at a time:
   1. Resolves the default branch to a commit with `git ls-remote` before
      anything else, so the cache key, the clone and the reports all name the
      same history.
   2. Clones bare, default branch only, no tags. The clone is full: the merge
      replay reads every blob, and with a partial clone (`--filter=blob:none`)
      git would fetch them one at a time. Only `mode=count` uses a treeless
      clone, because counting needs commits alone.
   3. Counts merges (`git rev-list --merges`, and with `--max-parents=2`).
      Below 500 two-parent merges the repository is dropped, and the drop is
      recorded with its count.
   4. Extracts the corpus (`experiments/replay/README.md`), with a time
      budget and a disk watchdog. When either runs out, the extractor gets
      SIGINT, finishes the merges in flight and keeps its partial file. The
      job then works on the complete records of that prefix.
   5. Counts git's verdict over every extracted record (`corpus-counts.json`).
   6. Replays a seeded sample of merges with both-changed files through the
      engines (`dibs-replay run --no-collide --sample N`), with a time budget.
   7. Computes the collision curves over every extracted merge
      (`dibs-replay run --no-engines`), with a time budget.
   8. Joins the two halves (`dibs-replay combine`) and writes `fleet.json`.
   The job uploads only the small files of `result/`, never the corpus.
3. **collect.** Runs `collect.py` over all artifacts of the run and puts the
   table in the run's summary page.

### Budgets

A GitHub runner has 4 cores, 16 GB of memory, about 14 GB free on `/` and a
larger disk on `/mnt`, and a 6 hour limit per job. The job uses the larger
disk and has a 115 minute limit by default (input `job_minutes`, at most
the 360 GitHub allows). Inside it, each stage has its own budget
(inputs `extract_minutes`, `engine_minutes`, `collide_minutes`, by default 50,
20 and 15), so a job ends near 90 minutes even for the largest histories.

### Resuming

The extractor resumes a partial corpus. When an extraction stops early, the
job saves its partial corpus to the Actions cache under the repository, the
commit, `max_merges` and the tools commit. A later run with the same
repository pinned to the same commit (`owner/name@<commit>`) and the same
`tools_ref` restores it and continues where it stopped. The cache holds 10 GB
per repository in total, so the largest partial corpora may not fit; the save
step is allowed to fail.

### Sharding

The extractor walks the whole history of one commit and has no way to start
in the middle, so a history cannot be split across parallel jobs without
changing the extractor. The fleet splits the work in time instead: budgets
per stage, and resumption across runs.

## What is recorded

`fleet.json`, per repository:

| Field | Meaning |
| --- | --- |
| `repo`, `head`, `head_date`, `branch` | What was replayed. |
| `run_url` | The workflow run. |
| `status` | `ok`, `incomplete` (a replay stage failed), `dropped`, `counted`, `failed`. |
| `reason` | Why it was dropped or failed. |
| `merges_total`, `merges_two_parent`, `commits` | Counts over the whole history at `head`. |
| `extract` | `complete`, or `partial: <why>` with the records kept in `merges_extracted`. |
| `engines`, `collide` | `done` or how the stage failed. |
| `*_seconds`, `clone_mb`, `corpus_mb`, `free_gb_after_clone` | How the job went. |
| `extract_command`, `settings`, `git_version`, `runner` | How to run it again. |

Next to it: `corpus-summary.json` (the extractor's summary, complete
extractions only), `corpus-counts.json` (git's verdict over the records the
job used) and `report.json` (the `dibs-replay` report, which names the
engine versions, the sample and the commit it was built from).

## Reproducing a number

Every row of `results/replay/fleet/README.md` links its run. The run page
names the commit of this repository it ran, and `fleet.json` names the
repository commit, the extraction command and the settings. To redo one
repository exactly:

```sh
gh workflow run replay-fleet.yml -f repos="<owner/name>@<head>" \
  -f tools_ref=<dibs commit> -f max_merges=<merges_extracted>
```

When the original extraction was partial, `max_merges=<merges_extracted>`
asks for the same oldest records explicitly. The engine sample is seeded
(`--seed 20261210` by default), so the same corpus gives the same sample. A
stage that stopped on its time budget depends on the speed of the runner;
pass larger budgets to finish it.

## Limits

- The engines run on a seeded sample of merges, not every merge. mergiraf
  and weave run on every file git reported as conflicted in the sample and
  on 5 % of the files git merged cleanly; git and dibs run on every file.
- A partial extraction covers the oldest part of the history. It is a sample
  of the early years, not of the whole history, and the tables say so.
- When the engine or collision stage stops on its budget, it has handled the
  merges in corpus order up to that point, which again favors older merges.
  `report.json` says so in `progress`.
- git's verdict is what `git merge-tree` in the runner's git does today, not
  what the maintainer saw.
- Hosted runners differ in speed between runs. Times in the reports are not
  benchmarks.

## Waves

The published results come from several runs, each with a list file in
this directory and the same tools commit (`tools_ref=ebd91532e35b`):

| Run | List | What it did |
| --- | --- | --- |
| wave 1 | `repos.txt` (first 19 entries) | Full replay, 2,000-merge engine sample, 10 minute collision budget |
| counts | `repos.txt`, `repos-replit.txt` | `mode=count`: two-parent merges of every candidate |
| wave 2 | `wave2.txt` | Full replay of every candidate with 500 merges or more not yet covered whole, 28 minute collision budget |
| wave 3 | linux and rust, pinned | Collision curves over the whole history (80 minute budget, `job_minutes=170`) |
| wave 4 | `wave4.txt`, pinned | `stages=engines`, `engine_sample=0`: the engines over every merge with a both-changed file |
| wave 5 | `wave5.txt`, pinned | The same as wave 4 for the three repositories left off its list, with budgets that end before the results freeze (`engine_minutes=110`, `job_minutes=180`) |

`collect.py` takes, for each repository, the collision curves from the run
that covered the most of its history and the engine replay from the run
that replayed the most (every merge beats a seeded sample, and a finished
seeded sample beats a run over every merge that stopped on its budget,
because that one covers only the oldest merges), and joins the
two only when both name the same commit. The run URLs of both are kept in
`fleet.json` (`collide_run_url`, `engines_run_url`).

## Outputs for the model

- `summary.json` holds a `repositories` list in the shape
  `model/dibs_model/capacity.py` reads, so
  `python -m dibs_model.capacity results/replay/fleet/summary.json` works.
- `headcount.json`: per repository, the pair overlap by file and by function
  and the headcount at 50 % and at 10 %, recomputed with the same closed
  form (the test checks the two agree), with its lower-bound caveat.
- `conflicts.json`: the counterfactual of a claim on a function. Of the
  real conflicts (files `git merge-file` cannot merge) in languages dibs
  parses, the share where both sides changed the same function or named
  entity, and of the same-entity overlaps, the share git merged cleanly
  anyway. Its engine row (`engines_on_real_conflicts`, and the sentence in
  `engine_line`) runs all four engines on every replayed file the recorded
  merge left conflicted, where the recorded merge is `git merge-tree` on the
  two parents. That set is close to the real conflicts but not equal to it
  (a different git command), and `engine_row_vs_real_conflicts` gives the
  exact overlap. Pooled as ratios of sums, with an interval from resampling
  repositories. `one_line` states it in a sentence, `rules` states the
  denominators.

Repositories dropped for too few merges, or that could not be counted, are
counted in the totals and not named in the results.
