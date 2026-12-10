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
| Team sizes | N=4 and N=8, all four arms, one seed (seed 1) per cell |
| Cells | 8 real cells, run one at a time on one laptop (8 cores, 8 GB RAM) with other jobs running |
| Final check | `check.sh` (full: scope, build, golden outputs and tests) on the trunk at the end of each cell |
| Speed | `bench.sh` on the final trunk, 5 pairs, against the lab baseline, with an A/A noise floor |

Each cell was run with

```
cd experiments/collide/harness
uv run --no-project python -m collide run --arm <arm> --agents <N> --model sonnet \
  --budget-min 12 --seed 1 --simon <simon binary> --bench-runs 5 --run-id <arm>-n<N>-sonnet-s1
```

and exported and compared with

```
uv run --no-project python -m collide.export --dest ../../../results/collide \
  --simon <simon binary> ../../../runs/collide/<arm>-n<N>-sonnet-s1 ...
uv run --no-project python -m collide.vs_prereg
```

The exact command, repository commit, Simon arguments, Claude Code version,
prompt and hook of each cell are in `cells/<cell>/meta.json`.

## Results

Dollars are the `total_cost_usd` Claude Code reports for each agent, which
it prices at API list prices; the plan was not billed per token. Tokens
count every kind and are mostly cache reads (in `both` at N=4, 1.69 M of
1.83 M; output tokens were 17 thousand). Speedup is `bench.sh`'s
`candidate.wall.overall.speedup`: the geometric mean over the lab's seven
units of median(baseline) / median(final trunk) wall time. Memory pressure
is macOS's level: 1 normal, 2 warn, 4 critical.

### N=4, seed 1

| | none | claims | gate | both |
|---|---:|---:|---:|---:|
| changes on the trunk at the end | 4 | 3 | 4 | 3 |
| agents with nothing on the trunk | 0 | 1 | 0 | 1 |
| conflicts (plain merges stopped, plus `merge_conflict` rejections) | 0 | 1 | 0 | 0 |
| rejected landings, by reason | n/a | n/a | 2 `stale` | 0 |
| trunk broken | 0 | 0 | 0 | 0 |
| claim denials / blocked edits | n/a | 3 / 5 | n/a | 3 / 7 |
| blocked time, summed over agents | 0 s | 101.7 s | 0 s | 60.8 s |
| spend | $0.77 | $0.79 | $0.78 | $0.81 |
| wasted spend (agents with nothing on the trunk) | $0.00 | $0.19 | $0.00 | $0.23 |
| wasted share | 0% | 23.5% | 0% | 28.0% |
| tokens / wasted tokens | 1.38 M / 0 | 1.54 M / 0.39 M | 1.73 M / 0 | 1.83 M / 0.55 M |
| final trunk builds and passes tests | yes | yes | yes | yes |
| final speedup (95% interval) | 0.90 (0.87 to 1.02) | 0.99 (0.85 to 1.09) | 1.02 (0.87 to 1.11) | 1.06 (0.90 to 1.18) |
| A/A noise floor | 0.96 | 1.06 | 0.99 | 1.13 |
| bench verdict | no difference shown | no difference shown | no difference shown | no difference shown |
| cell wall time | 106 s | 135 s | 154 s | 132 s |
| peak memory pressure | 1 | 2 | 2 | 2 |

### N=8, seed 1

| | none | claims | gate | both |
|---|---:|---:|---:|---:|
| changes on the trunk at the end | 4 | 6 | 7 | 8 |
| agents with nothing on the trunk | 4 | 2 | 1 | 0 |
| conflicts (plain merges stopped, plus `merge_conflict` rejections) | 4 | 0 | 0 | 0 |
| rejected landings, by reason | n/a | n/a | 6 `stale` | 0 |
| trunk broken | 0 | 0 | 0 | 0 |
| claim denials / blocked edits | n/a | 10 / 19 | n/a | 7 / 11 |
| blocked time, summed over agents | 0 s | 366.0 s | 0 s | 302.5 s |
| spend | $1.40 | $1.51 | $1.68 | $1.41 |
| wasted spend | $0.77 | $0.44 | $0.31 | $0.00 |
| wasted share | 54.8% | 29.4% | 18.1% | 0% |
| tokens / wasted tokens | 2.69 M / 1.50 M | 3.38 M / 1.01 M | 3.23 M / 0.85 M | 3.17 M / 0 |
| final trunk builds and passes tests | yes | yes | yes | yes |
| final speedup (95% interval) | 0.93 (0.88 to 1.04) | 0.97 (0.88 to 1.07) | 0.99 (0.78 to 1.13) | 1.05 (0.91 to 1.11) |
| A/A noise floor | 1.00 | 1.00 | 1.06 | 0.98 |
| bench verdict | no difference shown | no difference shown | no difference shown | no difference shown |
| cell wall time | 133 s | 174 s | 344 s | 233 s |
| peak memory pressure / swap in use | 1 / 2.7 GB | 1 / 3.1 GB | 2 / 4.7 GB | 1 / 3.2 GB |

### What happened, cell by cell

**N=4**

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

**N=8**

- **none.** Four of eight plain merges stopped on a conflict, three of them
  in `xutils.c` and one in `xdiffi.c`. Those four agents' work was lost: 54.8% of the
  spend.
- **claims.** No conflicts. Ten claim denials and 19 blocked edits, 366 s of
  blocked time summed over agents. Two agents (a1 and a6) were told to undo
  changes in functions others held, reverted them, and ended with nothing:
  the same pattern as `both` at N=4.
- **gate.** Seven agents landed. Six submissions from four agents were
  rejected as `stale`; three of those agents synced and then landed. a5 is the one with
  nothing: both of its ideas were already on the trunk from other agents,
  so it kept their versions when it synced. Its last landing attempt was
  refused by Simon as `nothing_to_land`; the harness labels that
  `rejected:error` in `summary.json`, but it is not a gate rejection and is
  not counted as one.
- **both.** All eight agents landed something. Seven claim denials and 11
  blocked edits, 302.5 s blocked; every agent that was blocked still
  landed a change afterwards. Nothing was wasted.

### Reading these eight cells

- **Wasted spend.** At N=8 the order was none 54.8%, claims 29.4%,
  gate 18.1%, both 0%. At N=4 it was the other way for the claims arms:
  claims 23.5% and both 28.0% against 0% in none and gate. With one seed per
  cell the N=4 waste in the claims arms comes from one agent each giving up
  after being told to undo its work, and `both` went from 28.0% at N=4 to
  0% at N=8. These are single samples, not effect sizes.
- **Conflicts.** Only plain Git merges without claims produced conflicts at
  N=8 (4 of 8). In the gated arms an overlap shows up as a `stale`
  rejection, not a conflict: the agent syncs and tries again before the
  trunk moves.
- **The gate's guarantee held in every gated cell** (no broken trunk, and
  `simon check-trace` passed on every trace), but no arm broke the trunk,
  so this sample does not show the gate preventing a broken trunk.
- **Speed.** No cell's speedup cleared its own noise floor, and N=8 was not
  faster than N=4 in any arm. Agents made small, local changes; none ran
  `bench.sh` themselves.

## Comparison with the pre-registration

`vs_prereg.json` applies fixed rules written before any cell ran, from each
prediction's `direction` and `counts_against` text. A prediction **fails**
when a counts-against rule fires or a direction check fails at every N
where it could be tested; it **holds** when every testable direction check
held and nothing counted against it, with data at both N; anything else is
**inconclusive**. The rules were not changed after the cells ran.

Result: **2 held, 1 failed, 3 inconclusive.**

| prediction | what the cells showed | verdict |
|---|---|---|
| **Conflicts.** Claims arms fewer than none and gate at N=8; conflicts in none rise faster than N | none rose from 0 to 4 (held). Claims and both had 0 at N=8, fewer than none's 4 but not fewer than gate's 0 (failed: the gate also had none, because overlaps become `stale` rejections there) | inconclusive |
| **Rejected landings.** both <= gate in `merge_conflict` rejections; rejections grow with N in both gate arms | both <= gate at both N (0 and 0, held); gate grew from 2 to 6 (held); both stayed at 0 and 0 (failed) | inconclusive |
| **Trunk broken.** At least one in none at N=8 "likely"; zero in gate and both by construction | none at N=8 had 0 broken trunks, so the direction check failed at the only N it covers; gate and both had 0 in all four cells, so the counts-against rule did not fire | **failed** |
| **Wasted spend.** Higher at N=8 than N=4 in every arm; claims lower than none at N=8; both lowest at N=8 | higher at N=8 in none, claims and gate (held); lower in both, 28.0% to 0% (failed); claims below none at N=8 and both lowest at N=8 (held) | inconclusive |
| **Blocked time.** Zero without claims, positive with them, N=8 more than twice N=4 | zero in none and gate; claims 101.7 s to 366.0 s (3.6 times), both 60.8 s to 302.5 s (5.0 times) | **held** |
| **Final trunk speedup.** Flat in N | no arm's N=8 interval cleared its N=4 interval | **held** |

On the failed one: the model called a broken trunk in `none` at N=8
"likely, not certain", and the fixed rule counts one cell without one as a
failure. That is how the rule was written, so the verdict stands; it is
also the weakest kind of failure, a single cell missing a "likely" event.

Sizes never decide a verdict, but they are reported next to each
observation. Against the sizes: the model put `none` at 0.2 to 0.7
conflicts at N=4 and 1.1 to 2.6 at N=8; the cells saw 0 and 4. It put
`none`'s wasted share at N=8 at roughly 13% to 32% from conflicts; the cell
saw 54.8%. Blocked time grew 3.6 and 5.0 times against a predicted ratio of
about 4.7.

## Cells set aside

- **`stopped/invalid-both-n8-sonnet-s1-run2-prompt`.** The first attempt at
  `both` N=8. A different piece of work had an uncommitted edit of the
  harness prompt in the same checkout, and this cell loaded it: all eight
  agents got a prompt from that other work, not the run-1 prompt. It was
  stopped about 3 minutes in, its lab branches were renamed
  `invalid/both-n8-sonnet-s1-run2-prompt*`, and `both` N=8 was rerun from a
  clean checkout. Its logs and transcripts are kept here; it is in no table
  and no verdict. Every other cell's prompt was checked: they match the
  committed prompt apart from the team size, and the hook settings match
  within each arm.

## Pilots

`pilots/` holds every real-model run made before the cells, kept so the
changes to the harness they forced are visible. None of them is a cell and
none enters `summary.json` or `vs_prereg.json`.

| pilot | what it showed | what changed |
|---|---|---|
| `stopped/pilot-none-n4-sonnet-s1-effort-default` | the earliest attempt at the `none` cell. Two of four agents stopped within 15 s with no change; the cell was stopped by hand and has no summary | agents run with `--effort high` and a prompt that asks them to use the time |
| `pilot-none-n1-sonnet-effort-high` | one agent with the new settings made and merged a change | kept |
| `pilot-none-n1-sonnet-attribution` | agent commits no longer carry an attribution trailer or the machine owner's Git identity | kept |
| `pilot-claims-n4-sonnet-s1-edit-hook-only` | the earliest attempt at the `claims` cell. Agents edited files from the shell (Python scripts), which the edit hook does not see; only one of four claimed anything, two conflicts, 60% wasted | added `dibs hook post-command`, which checks what a shell command changed; the claims arms hook it after every shell command |
| `pilot-claims-n2-sonnet-post-hook` | both agents edited from the shell and were claimed by the new hook | kept; the `claims` cell above was rerun with it |

The cell numbers above come only from runs after these changes. The
`claims` arm before the post-command hook was not a fair test of claims, so
its pilot is reported here and not used.

## Limits

- **One seed per cell.** Each number above is one sample. The
  pre-registration itself says a single cell cannot refute a size, and the
  swing in `both` from 28.0% wasted at N=4 to 0% at N=8 shows how far one
  agent's choice moves a cell.
- **Agents stop early.** Every agent finished in 42 to 342 s of a 720 s
  budget, after one or two changes. No agent was stopped at the limit. That
  matches the model's "one change per agent" assumption, but it means the
  cells measure one round of work, not 12 minutes of it.
- **The task is narrow.** 15 C files with a few hot functions; most agents
  went to the same handful (`xdl_hash_record_with_whitespace`, `get_hash`,
  `xdl_prepare_ctx`, `xdl_recs_cmp`).
- **Plain merges are done by the harness** in the `none` and `claims` arms,
  in finishing order, with the same quick check the gate uses; a merge that
  fails the check is reverted and counted as a broken trunk. None did.
- **The bench is noisy.** It ran on a laptop with other jobs; `bench.sh`
  marked the machine busy during six of the eight benches. The A/A noise
  floor ranged from 0.96 to 1.13 between cells, wider than any difference
  between arms.
- **Spend is an estimate.** Claude Code's reported list-price cost, not an
  invoice. Wasted spend counts every dollar of an agent with nothing on the
  trunk, including its reading and checking.
- **Memory.** The machine sat at pressure level 2 (warn) with about 2.4 GB
  of swap in use before any cell started. No cell reached critical
  pressure (the highest was level 2, with 4.7 GB of swap during `gate`
  N=8), and the harness's memory watchdog stopped none.
- **Claims do not sync worktrees.** The `claims` N=4 conflict shows that a
  claim granted after another agent merged does not update the new holder's
  base. That is a property of the arm as built.
- **Cell repository commits differ.** Other work was committed to the
  repository between cells; the `dibs` and `simon` binaries, the harness
  and the prompt were the same for every cell (see each `meta.json`).

## Files

```
summary.json            one row per cell (the tables above, with all fields)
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
stopped/                the cell set aside above (logs and transcripts only)
pilots/                 the pilots, same layout, with their own summary.json
```

Home and repository paths and the machine owner's Git identity are
replaced with `~`, `$REPO`, `$GIT_USER` and `$GIT_EMAIL` in every file.
Every trace passed `simon check-trace` (Exclusive, Claimed and Green on the
dibs arms); the result is stored in each row as `check_trace`.
