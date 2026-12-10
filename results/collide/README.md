# collide: real agents on one codebase, four arms

Real model agents worked at the same time on the Git xdiff lab
(`experiments/collide/lab`, 15 editable C files). The arms vary which half
of DIBS was on:

| arm | claims (the map) | gate (`dibs land`) | how a change reaches the trunk |
|-----|------------------|--------------------|--------------------------------|
| `none` | off | off | plain `git merge` by the harness, in finishing order |
| `claims` | on | off | plain `git merge` by the harness, in finishing order |
| `gate` | off | on | the agent runs `dibs land`; Simon checks it before the trunk moves |
| `both` | on | on | as `gate`, with claims |

The predictions these cells test were committed before any cell ran:
`results/model/prereg.json` (recorded 2026-12-10T09:38:19Z). The
comparison is `vs_prereg.json` in this directory.

## What was run

| | |
|---|---|
| Model | Sonnet, through headless Claude Code 2.1.341 on the owner's subscription plan (no API key), `--effort high` |
| Budget | 12 minutes per agent, the same for every cell |
| Team sizes run | **N=4 only so far**, all four arms, one seed (seed 1) each |
| Team sizes not run | N=8: see [Status of N=8](#status-of-n8) |
| Cells | 4 real cells, run one at a time on one laptop (8 cores, 8 GB RAM) with other jobs running |
| Final check | `check.sh` (full: scope, build, golden outputs and tests) on the trunk at the end of each cell |
| Speed | `bench.sh` on the final trunk, 5 pairs, against the lab baseline, with an A/A noise floor |

Each cell was run with

```
cd experiments/collide/harness
uv run --no-project python -m collide run --arm <arm> --agents 4 --model sonnet \
  --budget-min 12 --seed 1 --simon <simon binary> --bench-runs 5 --run-id <arm>-n4-sonnet-s1
```

and exported with

```
uv run --no-project python -m collide.export --dest ../../../results/collide \
  --simon <simon binary> ../../../runs/collide/<arm>-n4-sonnet-s1 ...
uv run --no-project python -m collide.vs_prereg
```

The exact command, repository commit, Simon arguments, Claude Code version,
prompt and hook of each cell are in `cells/<cell>/meta.json`.

## Results, N=4, seed 1

| | none | claims | gate | both |
|---|---:|---:|---:|---:|
| changes on the trunk at the end | 4 | 3 | 4 | 3 |
| agents with nothing on the trunk | 0 | 1 | 0 | 1 |
| conflicts (plain merges stopped, plus `merge_conflict` rejections) | 0 | 1 | 0 | 0 |
| rejected landings, by reason | n/a | n/a | 2 (`stale`) | 0 |
| trunk broken | 0 | 0 | 0 | 0 |
| claim denials / blocked edits | n/a | 3 / 5 | n/a | 3 / 7 |
| blocked time, summed over agents | 0 s | 101.7 s | 0 s | 60.8 s |
| spend, Claude Code's reported list price | $0.77 | $0.79 | $0.78 | $0.81 |
| wasted spend (agents with nothing on the trunk) | $0.00 | $0.19 | $0.00 | $0.23 |
| wasted share | 0% | 23.5% | 0% | 28.0% |
| tokens, all kinds | 1.38 M | 1.54 M | 1.73 M | 1.83 M |
| wasted tokens | 0 | 0.39 M | 0 | 0.55 M |
| final trunk builds and passes tests | yes | yes | yes | yes |
| final speedup (95% interval) | 0.90 (0.87 to 1.02) | 0.99 (0.85 to 1.09) | 1.02 (0.87 to 1.11) | 1.06 (0.90 to 1.18) |
| A/A noise floor | 0.96 | 1.06 | 0.99 | 1.13 |
| bench verdict | no difference shown | no difference shown | no difference shown | no difference shown |
| cell wall time | 106 s | 135 s | 154 s | 132 s |
| peak memory pressure (1 normal, 2 warn, 4 critical) | 1 | 2 | 2 | 2 |

Tokens are mostly cache reads (in `both`, 1.69 M of 1.83 M); output tokens
were 17 thousand in that cell. Dollars are the `total_cost_usd` Claude Code
reports for each agent, which it prices at API list prices; the plan was
not billed per token. Speedup is `bench.sh`'s
`candidate.wall.overall.speedup`: the geometric mean over the lab's seven
units of median(baseline) / median(final trunk) wall time.

### What happened, cell by cell

- **none.** Four agents, four different places (two in `xutils.c`, in
  different functions). Every plain merge was clean. Nothing was wasted.
- **claims.** a0 claimed `xdl_hash_record_with_whitespace`, changed it and
  merged; its claim was released when it finished. a1 then claimed the
  same function and changed it in a worktree that did not have a0's change.
  The claim was granted (nobody held it any more), and the plain merge of
  a1's branch stopped on a conflict. Claims kept the two edits apart in
  time but did not bring a1's worktree up to date. a2 waited 36 s for that
  same function, then took another one and landed.
- **gate.** Every agent landed through the gate. Two submissions touching
  `xdl_hash_record_with_whitespace` after a1 had landed it were rejected as
  `stale`; one agent resubmitted after syncing and landed, the other had
  already landed a different change. No conflict reached the trunk and
  nothing was wasted.
- **both.** a1 asked for functions a3 and a0 held, was denied, edited
  anyway, and the hook told it to undo each change; it reverted both
  changes and stopped with nothing landed. Its own last message: "I made
  two changes, and both passed `check.sh --quick`. The dibs hook ordered me
  to undo each one because another engineer held the function I had
  edited, so I reverted both." That agent is all of this cell's waste.

### Reading these four cells

- At N=4 on this task, the arms with claims wasted more than the arms
  without them (23.5% and 28.0% against 0% and 0%). Claims turned an
  overlap into an agent that gave up, where without claims the same overlap
  either merged cleanly (different functions in one file) or was settled by
  the gate. That is one seed per arm, so it is an observation, not an
  effect size.
- The gate did what it is for: no broken trunk and no conflict in either
  gated arm. No arm broke the trunk at N=4 either, so this sample does not
  show the gate preventing anything.
- No arm changed speed by more than the noise floor. Agents made small,
  local changes; none ran `bench.sh` themselves.

## Comparison with the pre-registration

`vs_prereg.json` applies fixed rules written from each prediction's
`direction` and `counts_against` text. With only N=4 run, **all six
predictions are inconclusive**: every direction in `prereg.json` compares
N=8 with N=4 or is stated at N=8. Nothing failed and nothing held.

| prediction | observed at N=4 | verdict |
|---|---|---|
| conflicts: claims arms fewer than none and gate at N=8 | none 0, claims 1, gate 0, both 0 | inconclusive (needs N=8) |
| rejected landings: both <= gate in `merge_conflict` | gate 0, both 0 (gate had 2 `stale`) | inconclusive (needs N=8) |
| trunk broken: zero in gate and both by construction | 0 and 0; the counts-against rule did not fire | inconclusive (the none check needs N=8) |
| wasted share higher at N=8 than N=4 | none 0%, claims 23.5%, gate 0%, both 28.0% | inconclusive (needs N=8) |
| blocked time at N=8 at least twice N=4 | claims 101.7 s, both 60.8 s | inconclusive (needs N=8) |
| speedup flat in N | 0.90 to 1.06, all inside the noise floor | inconclusive (needs N=8) |

Two observations sit against the sizes the model gave, though sizes never
decide a verdict: the model put `none` at N=4 at 0.2 to 0.7 conflicts and
saw 0, and it expected claims to lower waste, while at N=4 they raised it.

## Status of N=8

Not run yet at the time of this commit. This file will say plainly whether
it ran and what it showed, or why it could not run on this machine.

## Pilots

`pilots/` holds every real-model run made before the cells, kept so the
changes to the harness they forced are visible. None of them is a cell and
none enters `summary.json` or `vs_prereg.json`.

| pilot | what it showed | what changed |
|---|---|---|
| `stopped/pilot-none-n4-sonnet-s1-effort-default` | first attempt at the `none` cell. Two of four agents stopped within 15 s with no change; the cell was stopped by hand and has no summary | agents run with `--effort high` and a prompt that asks them to use the time |
| `pilot-none-n1-sonnet-effort-high` | one agent with the new settings made and merged a change | kept |
| `pilot-none-n1-sonnet-attribution` | agent commits no longer carry an attribution trailer or the machine owner's Git identity | kept |
| `pilot-claims-n4-sonnet-s1-edit-hook-only` | first attempt at the `claims` cell. Agents edited files from the shell (Python scripts), which the edit hook does not see; only one of four claimed anything, two conflicts, 60% wasted | added `dibs hook post-command`, which checks what a shell command changed; the claims arms hook it after every shell command |
| `pilot-claims-n2-sonnet-post-hook` | both agents edited from the shell and were claimed by the new hook | kept; the `claims` cell above was rerun with it |

The cell numbers above come only from the reruns after these changes. The
`claims` arm before the post-command hook was not a fair test of claims,
so its pilot is reported here and not used.

## Limits

- **One seed per cell.** Each number above is one sample. The
  pre-registration itself says a single cell cannot refute a size.
- **N=4 only** so far (see above).
- **Agents stop early.** Every agent finished in 42 to 154 s of a
  720 s budget after making one change. The budget never bound; agents
  were not killed at the limit. That matches the model's "one change per
  agent" assumption but means the cells measure one round of work, not
  12 minutes of it.
- **The task is narrow.** 15 C files with a few hot functions. Most
  agents went to the same three or four functions
  (`xdl_hash_record_with_whitespace`, `get_hash`, `xdl_prepare_ctx`).
- **Plain merges are done by the harness** in the `none` and `claims` arms,
  in finishing order, with the same quick check the gate uses; a merge that
  fails the check is reverted and counted as a broken trunk.
- **The bench is noisy.** It ran on a laptop with other jobs; `bench.sh`
  marked the machine busy during the `claims` and `gate` benches. The A/A
  noise floor ranged from 0.96 to 1.13 between cells, wider than any
  difference between arms.
- **Spend is an estimate.** Claude Code's reported list-price cost, not an
  invoice. Wasted spend counts every dollar of an agent with nothing on the
  trunk, including its reading and checking.
- **Memory.** The machine sat at pressure level 2 (warn) with about 2.4 GB
  of swap in use before any cell started. No cell reached critical
  pressure, and none was stopped by the harness's memory watchdog.
- **The agents' worktrees are not synced by claims.** The `claims` conflict
  above shows that a claim granted after another agent merged does not
  update the new holder's base. That is a property of the arm as built, not
  something the harness hides.
- **Cell repository commits differ.** Other work was committed to the
  repository between cells; the `dibs` and `simon` binaries and the harness
  were the same for every cell (see each `meta.json`).

## Files

```
summary.json            one row per cell (the table above, with all fields)
vs_prereg.json          every prediction, observation, check and verdict
cells/<cell>/
  events.jsonl          harness and Simon events merged, checked with simon check-trace
  simon-events.jsonl    Simon's own trace (dibs arms), also checked
  receipts.jsonl        signed landing receipts (gated arms)
  summary.json          the harness summary
  meta.json             command, commits, versions, prompt, hook, prices
  row.json              the row in ../summary.json
  harness.log
  a<i>.stream.jsonl.gz  each agent's full Claude Code transcript (stream-json)
pilots/                 the same layout for the pilots, with its own summary.json
```

Home and repository paths and the machine owner's Git identity are
replaced with `~`, `$REPO`, `$GIT_USER` and `$GIT_EMAIL` in every file.
Every trace passed `simon check-trace` (Exclusive, Claimed and Green on the
dibs arms); the result is stored in each row as `check_trace`.
