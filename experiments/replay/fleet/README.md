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
```

Details of the job, its budgets and what it records follow below.
