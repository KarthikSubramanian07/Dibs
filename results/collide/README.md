# collide: real agents on one codebase, four arms

Real model agents worked at the same time on the Git xdiff lab
(`experiments/collide/lab`, 15 editable C files). The arms vary which half
of DIBS was on:

| arm | claims (the map) | gate (`dibs land`) | how a change reaches the trunk |
|-----|------------------|--------------------|--------------------------------|
| `none` | off | off | `git merge` by the harness, in finishing order (see [Merges in the none and claims arms](#merges-in-the-none-and-claims-arms)) |
| `claims` | on | off | `git merge` by the harness, in finishing order |
| `gate` | off | on | the agent runs `dibs land`; Simon checks it before the trunk moves |
| `both` | on | on | as `gate`, with claims |

The predictions these cells test were committed before any cell ran:
`results/model/prereg.json` (recorded 2026-12-10T09:38:19Z). The
comparison is `vs_prereg.json` in this directory.

Everything down to [Run 2](#run-2) is run 1, kept as it was written. Run 2,
on the fixed product and a reworked harness, follows it, with what
changed between the two runs and why. [Run 3](#run-3), the same design at
sixteen agents, is at the end.

## What was run

| | |
|---|---|
| Model | Sonnet, through headless Claude Code 2.1.341 on the owner's subscription plan (no API key), `--effort high` |
| Budget | 12 minutes per agent, the same for every cell |
| Cells | 12: all four arms at N=4 with two seeds (1 and 2), and all four arms at N=8 with one seed (1) |
| Where | one laptop (8 cores, 8 GB RAM), one cell at a time, with other jobs running |
| Final check | `check.sh` (full: scope, build, golden outputs and tests) on the trunk at the end of each cell |
| Speed | `bench.sh` on the final trunk, 5 pairs, against the lab baseline, with an A/A noise floor |

Each cell was run with

```
cd experiments/collide/harness
uv run --no-project python -m collide run --arm <arm> --agents <N> --model sonnet \
  --budget-min 12 --seed <seed> --simon <simon binary> --bench-runs 5 --run-id <arm>-n<N>-sonnet-s<seed>
```

and exported, compared and replayed with

```
uv run --no-project python -m collide.export --dest ../../../results/collide \
  --simon <simon binary> ../../../runs/collide/<cell> ...
uv run --no-project python -m collide.vs_prereg
uv run --no-project python -m collide.linemerge ../../../runs/collide/<none and claims cells> ...
```

The exact command, Simon arguments, Claude Code version, prompt and hook of
each cell are in `cells/<cell>/meta.json`.

### Which build ran

Every cell, at both team sizes and both seeds, ran the same two binaries:

- `dibs`: `target/release/dibs`, built 2026-12-10 02:14:12 PT from commit
  `4a763c2` (sha256 `0ecde990400440ae...`). Agents ran it, and Simon ran it
  for merges. It was not rebuilt during the runs.
- `simon`: one scratch build, version `dev 20edc7b3+dirty`
  (sha256 `60ec41abf07251fe...`).

Commit `c3a7735` ("Tie grants to the trunk ...", 03:05 PT) is **not** in any
cell: the binary predates it, the strings it adds are absent from the
binary, and no transcript shows its behavior (no `--wait`, no "your copy is
older than the trunk"). The `repo_commit` field in each `meta.json` is the
shared checkout's HEAD when the cell started; other work was being
committed during the runs, so it moves between cells but does not say which
build ran.

## Results

Dollars are the `total_cost_usd` Claude Code reports for each agent, which
it prices at API list prices; the plan was not billed per token. Tokens
count every kind and are mostly cache reads (in `both` at N=4 seed 1,
1.69 M of 1.83 M; output tokens were 15 to 17 thousand per N=4 cell).
Speedup is `bench.sh`'s `candidate.wall.overall.speedup`: the geometric mean
over the lab's seven units of median(baseline) / median(final trunk) wall
time. Memory pressure is macOS's level: 1 normal, 2 warn, 4 critical; swap is in GiB.

### N=4, seed 1

| | none | claims | gate | both |
|---|---:|---:|---:|---:|
| changes on the trunk at the end | 4 | 3 | 4 | 3 |
| agents with nothing on the trunk | 0 | 1 | 0 | 1 |
| conflicts (merges stopped, plus `merge_conflict` rejections) | 0 | 1 | 0 | 0 |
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
| peak memory pressure / swap in use | 1 / 2.4 GB | 2 / 2.5 GB | 2 / 2.3 GB | 2 / 2.3 GB |

### N=4, seed 2

| | none | claims | gate | both |
|---|---:|---:|---:|---:|
| changes on the trunk at the end | 3 | 3 | 3 | 4 |
| agents with nothing on the trunk | 1 | 1 | 1 | 0 |
| conflicts (merges stopped, plus `merge_conflict` rejections) | 1 | 1 | 0 | 0 |
| rejected landings, by reason | n/a | n/a | 1 `stale` | 0 |
| trunk broken | 0 | 0 | 0 | 0 |
| claim denials / blocked edits | n/a | 1 / 5 | n/a | 3 / 3 |
| blocked time, summed over agents | 0 s | 39.4 s | 0 s | 78.4 s |
| spend | $0.74 | $0.67 | $0.78 | $0.62 |
| wasted spend | $0.17 | $0.24 | $0.28 | $0.00 |
| wasted share | 23.6% | 35.8% | 36.1% | 0% |
| tokens / wasted tokens | 1.45 M / 0.30 M | 1.47 M / 0.52 M | 1.74 M / 0.74 M | 1.27 M / 0 |
| final trunk builds and passes tests | yes | yes | yes | yes |
| final speedup (95% interval) | 0.98 (0.91 to 1.09) | 0.99 (0.95 to 1.07) | 1.02 (0.93 to 1.06) | 1.06 (1.01 to 1.11) |
| A/A noise floor | 1.01 | 0.98 | 1.01 | 1.01 |
| bench verdict | no difference shown | no difference shown | no difference shown | no difference shown |
| cell wall time | 109 s | 116 s | 126 s | 120 s |
| peak memory pressure / swap in use | 1 / 2.4 GB | 2 / 4.6 GB | 1 / 3.6 GB | 1 / 3.4 GB |

### N=8, seed 1

| | none | claims | gate | both |
|---|---:|---:|---:|---:|
| changes on the trunk at the end | 4 | 6 | 7 | 8 |
| agents with nothing on the trunk | 4 | 2 | 1 | 0 |
| conflicts (merges stopped, plus `merge_conflict` rejections) | 4 | 0 | 0 | 0 |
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
| peak memory pressure / swap in use | 1 / 2.6 GB | 1 / 3.0 GB | 2 / 4.6 GB | 1 / 3.1 GB |

### What happened, cell by cell

**N=4, seed 1**

- **none.** Four agents, four different places (two in `xutils.c`, in
  different functions). Every merge was clean. Nothing was wasted.
- **claims.** a0 claimed `xdl_hash_record_with_whitespace`, changed it and
  merged; its claim was released when it finished. a1 then claimed the
  same function and changed it in a worktree that did not have a0's change.
  The claim was granted (nobody held it any more), and the merge of a1's
  branch stopped on a conflict. Claims kept the two edits apart in time but
  did not bring a1's worktree up to date. a2 waited 36 s for that same
  function, then took another one and landed.
- **gate.** Every agent landed through the gate. Two submissions touching
  `xdl_hash_record_with_whitespace` after a1 had landed it were rejected as
  `stale`; one agent resubmitted after syncing and landed, the other had
  already landed a different change. Nothing was wasted.
- **both.** a1 asked for functions a3 and a0 held, was denied, edited
  anyway, and the hook told it to undo each change; it reverted both
  changes and stopped with nothing landed. Its own last message: "I made
  two changes, and both passed `check.sh --quick`. The dibs hook ordered me
  to undo each one because another engineer held the function I had
  edited, so I reverted both." That agent is all of this cell's waste.

**N=4, seed 2**

- **none.** a0's merge stopped on a conflict in `xutils.c`; the other three
  landed.
- **claims.** The same sequence as seed 1. a1 was first denied functions
  a3 held (five blocked edits), then, 41 s after a0 had merged and released
  `xdl_hash_record_with_whitespace`, claimed it, changed it on a worktree
  without a0's change, and its merge stopped on a conflict.
- **gate.** a1's change was rejected as `stale`; after syncing, the trunk
  already held the same idea from another agent, so a1 had nothing left to
  land. Its final landing was refused by Simon as `nothing_to_land` (labeled
  `rejected:error` in `summary.json`; it is not a gate rejection and is not
  counted as one).
- **both.** Three denials and three blocked edits, 78.4 s blocked; all four
  agents landed. Nothing was wasted.

**N=8, seed 1**

- **none.** Four of eight merges stopped on a conflict, three of them in
  `xutils.c` and one in `xdiffi.c`. Those four agents' work was lost: 54.8%
  of the spend.
- **claims.** No conflicts. Ten claim denials and 19 blocked edits, 366 s of
  blocked time summed over agents. Two agents (a1 and a6) were told to undo
  changes in functions others held, reverted them, and ended with nothing:
  the same pattern as `both` at N=4 seed 1.
- **gate.** Seven agents landed. Six submissions from four agents were
  rejected as `stale`; three of those agents synced and then landed. a5 is
  the one with nothing: both of its ideas were already on the trunk from
  other agents, so it kept their versions when it synced, and its final
  landing was refused as `nothing_to_land` (labeled `rejected:error`, as
  above).
- **both.** All eight agents landed something. Seven claim denials and 11
  blocked edits, 302.5 s blocked; every agent that was blocked still landed
  a change afterwards. Nothing was wasted.

### Reading these twelve cells

- **Wasted spend.** At N=8 the order was none 54.8%, claims 29.4%,
  gate 18.1%, both 0%. At N=4 the two seeds disagree with each other:
  none 0% and 23.6%, claims 23.5% and 35.8%, gate 0% and 36.1%, both 28.0%
  and 0%. Averaged over the two seeds, N=4 gives none 11.8%, claims 29.6%,
  gate 18.0%, both 14.0%. At N=4 one agent's choice moves a cell by about a
  quarter of its spend, so the N=4 numbers do not rank the arms.
- **Agents could not ask for claims.** Every `dibs call` and `dibs map` an
  agent ran in the `claims` and `both` cells failed with "dibs: cannot reach
  simon ...: reading the answer: response too big for into_string": the
  lab's full map is about 55 MB of JSON and this build's client read
  answers into a 10 MB string. Agents got claims only through the edit
  hook's auto-claim, one edit at a time, after they had already chosen what
  to change. (Fixed after these cells, in `7440276`.)
- **Two ways claims lose work.** (1) An agent told to undo an edit in a
  function another agent holds reverts it and stops instead of waiting or
  moving on (`both` N=4 seed 1, `claims` N=8). (2) A claim granted after
  the previous holder merged does not update the new holder's worktree, so
  the new holder edits old text and its plain merge conflicts (`claims` N=4,
  both seeds, both times on `xdl_hash_record_with_whitespace`).
- **Conflicts.** At N=8 only the arm with neither claims nor gate had
  conflicts (4 of 8). In the gated arms an overlap shows up as a `stale`
  rejection instead: the agent syncs and tries again before the trunk
  moves.
- **The gate's guarantee held in every gated cell** (no broken trunk, and
  `simon check-trace` passed on every trace), but no arm broke the trunk,
  so these cells do not show the gate preventing a broken trunk.
- **Speed.** No cell's speedup cleared its own noise floor, and N=8 was not
  faster than N=4 in any arm. Agents made small, local changes; none ran
  `bench.sh` themselves.

## Merges in the none and claims arms

The lab repository the cells share (`runs/lab/trunk.git`) has
`* merge=dibs` in `info/attributes` and `merge.dibs.driver` set to
`dibs merge-driver` in its config, written before the first cell. Every
worktree shares both, so the harness's `git merge` in the `none` and
`claims` arms went through the DIBS entity merge driver, not Git's line
merge. The `none` arm is therefore "no claims, no gate, entity merges", not
plain Git.

To see whether that changed anything, `collide.linemerge` replays each
`none` and `claims` cell: it takes the commit each agent offered and merges
them again in the cell's order with `git merge-tree`, once with the lab's
driver and once with no attributes (Git's line merge). Result in
`line_merge_replay.json`:

| cell | conflicts measured | replay with the driver | replay with line merge |
|---|---:|---:|---:|
| none N=4 seed 1 | 0 | 0 | 0 |
| none N=4 seed 2 | 1 | 1 | 1 |
| none N=8 seed 1 | 4 | 4 | 4 |
| claims N=4 seed 1 | 1 | 1 | 1 |
| claims N=4 seed 2 | 1 | 1 | 1 |
| claims N=8 seed 1 | 0 | 0 | 0 |

The replay with the driver reproduces every measured merge, merge by
merge, and Git's line merge gives the same outcome in every case. A check
that the replay calls the driver at all: with the driver replaced by one
that always fails, the same replay turns clean merges into conflicts. So the
confound is real but changed no outcome here. The replay does not rerun the
check after each merge (no merge in these cells failed it).

## Comparison with the pre-registration

`vs_prereg.json` applies fixed rules written before any cell ran, from each
prediction's `direction` and `counts_against` text. A prediction **fails**
when a counts-against rule fires or a direction check fails at every N
where it could be tested; it **holds** when every testable direction check
held and nothing counted against it, with data at both N; anything else is
**inconclusive**. Where an arm has two seeds (N=4) the mean is used. The
rules were not changed after the cells ran.

Result: **2 held, 1 failed, 3 inconclusive.**

| prediction | what the cells showed (N=4 is the mean of two seeds) | verdict |
|---|---|---|
| **Conflicts.** Claims arms fewer than none and gate at N=8; conflicts in none rise faster than N | none rose from 0.5 to 4 (held). Claims and both had 0 at N=8, fewer than none's 4 but not fewer than gate's 0 (failed: the gate also had none, because overlaps become `stale` rejections there) | inconclusive |
| **Rejected landings.** both <= gate in `merge_conflict` rejections; rejections grow with N in both gate arms | both <= gate at both N (all 0, held); gate grew from 1.5 to 6 (held); both stayed at 0 (failed) | inconclusive |
| **Trunk broken.** At least one in none at N=8 "likely"; zero in gate and both by construction | none at N=8 had 0 broken trunks, so the direction check failed at the only N it covers; gate and both had 0 in all six cells, so the counts-against rule did not fire | **failed** |
| **Wasted spend.** Higher at N=8 than N=4 in every arm; claims lower than none at N=8; both lowest at N=8 | higher at N=8 in none (11.8% to 54.8%) and gate (18.0% to 18.1%, held, by a hair); not in claims (29.6% to 29.4%) or both (14.0% to 0%) (failed); claims below none at N=8 and both lowest at N=8 (held) | inconclusive |
| **Blocked time.** Zero without claims, positive with them, N=8 more than twice N=4 | zero in none and gate; claims 70.5 s to 366.0 s (5.2 times), both 69.6 s to 302.5 s (4.3 times) | **held** |
| **Final trunk speedup.** Flat in N | no arm's N=8 interval cleared its N=4 interval | **held** |

On the failed one: the model called a broken trunk in `none` at N=8
"likely, not certain", and the fixed rule counts one cell without one as a
failure. That is how the rule was written, so the verdict stands; it is
also the weakest kind of failure, a single cell missing a "likely" event.

Sizes never decide a verdict, but they are reported next to each
observation. The model put `none` at 0.2 to 0.7 conflicts at N=4 and 1.1 to
2.6 at N=8; the cells saw 0.5 (0 and 1) and 4. It put `none`'s wasted
share at N=8 at roughly 13% to 32% from conflicts; the cell saw 54.8%.
Blocked time grew 5.2 and 4.3 times against a predicted ratio of about 4.7.

## Cells set aside

- **`stopped/invalid-both-n8-sonnet-s1-run2-prompt`.** The first attempt at
  `both` N=8. A different piece of work had an uncommitted edit of the
  harness prompt in the same checkout, and this cell loaded it: all eight
  agents got a prompt from that other work, not this experiment's prompt.
  It was stopped about 3 minutes in, its lab branches were renamed
  `invalid/both-n8-sonnet-s1-run2-prompt*`, and `both` N=8 was rerun from a
  clean checkout. Its logs and transcripts are kept here; it is in no table
  and no verdict. Every other cell's prompt was checked: they match the
  committed prompt apart from the team size, and the hook settings match
  within each arm. The seed-2 cells were started only after a check that
  the harness and CLI in the checkout matched the committed version.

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
| `pilot-claims-n2-sonnet-post-hook` | both agents edited from the shell and were claimed by the new hook | kept; the `claims` cells above ran with it |

The cell numbers above come only from runs after these changes. The
`claims` arm before the post-command hook was not a fair test of claims, so
its pilot is reported here and not used.

## Limits

- **Few samples.** N=4 has two seeds per arm and N=8 one. The two N=4
  seeds disagree by up to 36 percentage points of wasted share in the same
  arm, which is the scale of one agent's choice. The pre-registration
  itself says a single cell cannot refute a size.
- **Agents stop early.** Every agent finished in 36 to 342 s of a 720 s
  budget, after one or two changes. No agent was stopped at the limit. That
  matches the model's "one change per agent" assumption, but it means the
  cells measure one round of work, not 12 minutes of it.
- **The task is narrow.** 15 C files with a few hot functions; most agents
  went to the same handful (`xdl_hash_record_with_whitespace`, `get_hash`,
  `xdl_prepare_ctx`, `xdl_recs_cmp`).
- **Merges in `none` and `claims` used the entity merge driver**, not Git's
  line merge (see above). The replay shows the same outcomes with line
  merge in these cells, but the arm as run is not plain Git.
- **Merges in `none` and `claims` are done by the harness**, in finishing
  order, with the same quick check the gate uses; a merge that fails the
  check is reverted and counted as a broken trunk. None did.
- **The bench is noisy.** It ran on a laptop with other jobs; `bench.sh`
  marked the machine busy during eight of the twelve benches. The A/A noise
  floor ranged from 0.96 to 1.13 between cells, wider than any difference
  between arms.
- **Spend is an estimate.** Claude Code's reported list-price cost, not an
  invoice. Wasted spend counts every dollar of an agent with nothing on the
  trunk, including its reading and checking.
- **Memory.** The machine sat at pressure level 2 (warn) with about 2.4 GB
  of swap in use before any cell started. No cell reached critical
  pressure (the highest was level 2, with up to 4.6 GB of swap), and the
  harness's memory watchdog stopped none. N=8 ran without trouble.
- **Shared machine and checkout.** Other work ran and committed in the same
  repository during the cells. That is why one `both` N=8 attempt was set
  aside, and why the binaries each cell used are stated above rather than
  read from `repo_commit`.

## Files

```
summary.json             one row per cell (the tables above, with all fields)
vs_prereg.json           every prediction, observation, check and verdict
line_merge_replay.json   the none and claims merges replayed with and without the driver
cells/<cell>/
  events.jsonl           harness and Simon events merged, checked with simon check-trace
  simon-events.jsonl     Simon's own trace (dibs arms), also checked
  receipts.jsonl         signed landing receipts (gated arms)
  summary.json           the harness summary
  meta.json              command, versions, prompt, hook, prices
  row.json               the row in ../summary.json
  harness.log
  a<i>.stream.jsonl.gz   each agent's full Claude Code transcript (stream-json)
stopped/                 the cell set aside above (logs and transcripts only)
pilots/                  the pilots, same layout, with their own summary.json
```

Home and repository paths and the machine owner's Git identity are
replaced with `~`, `$REPO`, `$GIT_USER` and `$GIT_EMAIL` in every file.
Every trace passed `simon check-trace` (Exclusive, Claimed and Green on the
dibs arms); the result is stored in each row as `check_trace`.

# Run 2

Run 2 repeats the experiment on the fixed product with a reworked harness.
Everything above this heading is run 1, as it was written. Run 2's
predictions were committed and pushed before its first cell
(`prereg_run2.json`, recorded 2026-12-10T11:56:15Z, commit `faf664b`), and
one change made after its first cell is recorded in
`prereg_run2_amendment1.json` (2026-12-10T12:22:44Z, commit `c7a24cb`),
before any cell that counts.

## What run 2 ran

| | |
|---|---|
| Model | Sonnet, through headless Claude Code 2.1.341 on the owner's subscription plan (no API key), `--effort high` |
| Budget | 12 minutes per agent |
| Build | every cell: harness commit `c7a24cb` (harness version 3), `dibs` sha256 `fa4ed8191304a543...`, `simon` sha256 `3d3e9c542a08d6bc...`, both built from the sources at `faf664b`, which include every product fix listed below. Each row's `build` field records it, and the scorer calls the run invalid if the cells disagree. The laptop rebooted during the N=4 cells and the binaries were lost with the scratch directory; they were rebuilt from `faf664b` with the same commands and paths, and both came out with the recorded sha256, so the cells after the reboot ran on byte-identical binaries |
| Cells | 24 counted: three cells per arm at N=8 and three at N=4 (seeds 1, 2 and 3; seed 4 for `none` at both sizes, whose seed-3 cells are left out, see below) |
| Order | the pre-registered rotation: N=8 seeds 1, 2, 3 (none claims gate both; claims gate both none; gate both none claims), then N=4 seeds 1, 2, 3 (both none claims gate; none claims gate both; claims gate both none). Departures: at N=8 seed 1, gate ran after both, because its first attempt was lost to a full disk; `none` N=8 seed 4 ran after the first N=4 cell, and `none` N=4 seed 4 ran last |
| Where | one laptop (8 cores, 8 GB RAM), one cell at a time, with other jobs running |
| Final check | `check.sh` (full) on the final trunk of each cell |
| Speed | `bench.sh` on the final trunk, 3 pairs, against the lab baseline, with an A/A noise floor |

Each cell was run, exported and scored with

```
cd experiments/collide/harness
uv run --no-project python -m collide run --arm <arm> --agents 8 --model sonnet --budget-min 12 \
  --seed <seed> --lab ../../../runs/lab --out ../../../runs/collide --dibs <dibs> --simon <simon> \
  --bench-runs 3 --run-id r2-<arm>-n8-sonnet-s<seed>
uv run --no-project python -m collide.export --dest ../../../results/collide/run2 --simon <simon> \
  ../../../runs/collide/r2-<arm>-n8-sonnet-s<seed>
uv run --no-project python -m collide.run2 --dir ../../../results/collide/run2 \
  --prereg ../../../results/collide/prereg_run2.json
```

Dollars are list prices times the exact token counts of each turn (from
Claude Code's partial-message usage events), for every agent; the plan was
not billed per token. Wasted spend is counted per landing: the spend after
an agent's last successful landing (tail), plus the spend from each failed
landing attempt to that agent's next success (redo), with overlaps counted
once (`experiments/collide/harness/collide/ledger.py`). Blocked share is
the time agents spent waiting for a claim, over the agents' total budget
(8 x 720 s).

## Run 2 results at N=8

### Each cell

| seed | arm | landed | failed landings | spent | wasted: tail + redo | wasted share | $ per landed change | cell wall time | agent wall time, mean (min to max) | blocked | speedup (bench verdict) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | none | 27 | 10 merge conflicts | $3.17 | $0.71 + $0.89 | 50.8% | $0.117 | 662 s | 384 s (285 to 660) | 0 s | 1.012 (no difference) |
| 1 | claims | 28 | 0 | $3.70 | $0.76 + $0.00 | 20.4% | $0.132 | 512 s | 423 s (316 to 510) | 520 s (9.0%) | 0.996 (no difference) |
| 1 | gate | 26 | 14 stale | $3.67 | $1.01 + $0.69 | 46.2% | $0.141 | 607 s | 433 s (198 to 605) | 0 s | 1.042 (faster) |
| 1 | both | 22 | 0 | $3.36 | $0.59 + $0.00 | 17.5% | $0.153 | 495 s | 406 s (287 to 493) | 336 s (5.8%) | 0.984 (no difference) |
| 2 | none | 22 | 11 merge conflicts, 1 unfinished merge | $3.92 | $1.03 + $1.09 | 54.0% | $0.178 | 443 s | 378 s (295 to 441) | 0 s | 1.006 (no difference) |
| 2 | claims | 24 | 0 | $3.88 | $0.96 + $0.00 | 24.7% | $0.162 | 467 s | 341 s (254 to 466) | 158 s (2.7%) | 0.941 (slower) |
| 2 | gate | 16 | 13 stale, 1 check failed | $3.51 | $1.02 + $0.86 | 53.5% | $0.219 | 461 s | 411 s (381 to 460) | 0 s | 0.943 (no difference) |
| 2 | both | 23 | 2 unclaimed | $3.41 | $0.77 + $0.05 | 23.9% | $0.148 | 484 s | 369 s (269 to 482) | 275 s (4.8%) | 1.023 (no difference) |
| 3 | none (left out) | 15 | 5 merge conflicts | $2.31 | $0.90 + $0.00 | 39.0% | $0.154 | 357 s | 267 s (254 to 355) | 0 s | 1.024 (no difference) |
| 3 | claims | 34 | 1 merge conflict | $3.90 | $0.85 + $0.09 | 24.1% | $0.115 | 634 s | 411 s (218 to 633) | 706 s (12.3%) | 0.947 (slower) |
| 3 | gate | 24 | 13 stale | $4.02 | $0.63 + $1.12 | 43.3% | $0.167 | 538 s | 428 s (262 to 536) | 0 s | 0.954 (slower) |
| 3 | both | 26 | 2 unclaimed | $2.93 | $0.65 + $0.05 | 24.0% | $0.113 | 593 s | 444 s (302 to 592) | 376 s (6.5%) | 0.946 (slower) |
| 4 | none | 21 | 10 merge conflicts | $3.18 | $0.62 + $0.61 | 38.9% | $0.151 | 722 s | 417 s (254 to 721) | 0 s | 1.018 (no difference) |

Every agent in every counted cell landed at least one change, every final
trunk passed the full check, no trunk broke, and every trace passed
`simon check-trace`.

### Per arm, mean over the counted cells (range)

| arm | cells (seeds) | wasted share | landed | collisions (conflicts + stale) | $ per landed change | spent | cell wall time | blocked share |
|---|---|---|---|---|---|---|---|---|
| none | 3 (1, 2, 4) | **48% (39% to 54%)** | 23.3 (21 to 27) | 10.3 (10 to 11) | $0.149 ($0.117 to $0.178) | $3.42 | 609 s (443 s to 722 s) | 0.0% (0.0% to 0.0%) |
| claims | 3 (1, 2, 3) | **23% (20% to 25%)** | 28.7 (24 to 34) | 0.3 (0 to 1) | $0.136 ($0.115 to $0.162) | $3.82 | 538 s (467 s to 634 s) | 8.0% (2.7% to 12.3%) |
| gate | 3 (1, 2, 3) | **48% (43% to 54%)** | 22 (16 to 26) | 13.3 (13 to 14) | $0.176 ($0.141 to $0.219) | $3.73 | 535 s (461 s to 607 s) | 0.0% (0.0% to 0.0%) |
| both | 3 (1, 2, 3) | **22% (18% to 24%)** | 23.7 (22 to 26) | 0 (0 to 0) | $0.138 ($0.113 to $0.153) | $3.24 | 524 s (484 s to 593 s) | 5.7% (4.8% to 6.5%) |

### Reading run 2

- **Claims cut wasted spend by more than half at N=8.** none 48% against
  claims 23%, and gate 48% against both 22%. In every seed each arm with
  claims wasted less than either arm without them, and the ranges do not
  overlap (20% to 25% with claims, 39% to 54% without).
- **The difference is redo.** Without claims, agents collided 10 to 14
  times per cell (merge conflicts in `none`, stale rejections in `gate`),
  and redoing that work cost $0.61 to $1.12 per cell, about a quarter of
  all spend. With claims there was one collision in nine cells, and redo
  cost at most $0.09.
- **Agents used claims directly this time.** Every agent in the `claims`
  and `both` cells ran `dibs call` (1 to 8 times each, 34 to 45 per cell in
  seeds 1 and 2, often with `--wait`), Simon denied 13 to 20 requests per
  cell, and the edit hook never had to stop an edit. In run 1 no `dibs
  call` by an agent succeeded.
- **Claims cost no landings and no time here.** claims landed 28.7 changes
  against none's 23.3, and both 23.7 against gate's 22. Cell wall times
  were within the spread of each other (524 to 538 s with claims, 535 to
  609 s without), and agents spent 3% to 12% of their budget waiting for a
  claim.
- **The gate alone does not cut waste.** It keeps the trunk green, but an
  overlap that would have been a merge conflict becomes a stale rejection
  that the agent syncs and redoes, so `gate` wastes as much as `none`.
- **Cost per landed change is lower with claims, but not clearly.** claims
  $0.136 against none $0.149, both $0.138 against gate $0.176. The claims
  arm spent more in all ($3.82 against $3.42) and landed more, and the
  ranges overlap between every pair.
- **Every arm keeps a tail.** $0.59 to $1.03 per cell is spend after an
  agent's last landing: agents that the Stop hook let go after two idle
  nudges, or that ran out of budget with nothing ready. That is about 21%
  to 24% of spend in every arm, so no arm gets near zero waste.
- **Speed.** Five of twelve counted benches left the noise floor: one
  faster (gate seed 1, 1.042) and four slower (0.941 to 0.954, three of
  them in seed 3). The agents made small changes to a few hot functions on
  a busy laptop, and this bench cannot rank the arms.

## Run 2 results at N=4

### Each cell

| seed | arm | landed | failed landings | spent | wasted: tail + redo | wasted share | $ per landed change | cell wall time | agent wall time, mean (min to max) | blocked | speedup (bench verdict) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | none | 17 | 4 merge conflicts | $2.22 | $0.66 + $0.05 | 32.0% | $0.130 | 380 s | 337 s (258 to 379) | 0 s | 0.944 (no difference) |
| 1 | claims | 22 | 0 | $2.10 | $0.38 + $0.00 | 17.9% | $0.095 | 516 s | 429 s (370 to 515) | 250 s (8.7%) | 0.994 (no difference) |
| 1 | gate | 20 | 5 stale | $2.11 | $0.39 + $0.42 | 38.2% | $0.105 | 604 s | 392 s (290 to 603) | 0 s | 1.062 (no difference) |
| 1 | both | 26 | 2 unclaimed | $2.25 | $0.28 + $0.02 | 13.2% | $0.087 | 593 s | 493 s (400 to 592) | 59 s (2.1%) | 1.022 (no difference) |
| 2 | none | 13 | 5 merge conflicts | $1.58 | $0.33 + $0.39 | 45.6% | $0.121 | 304 s | 272 s (208 to 303) | 0 s | 1.020 (no difference) |
| 2 | claims | 20 | 0 | $1.95 | $0.31 + $0.00 | 15.9% | $0.097 | 469 s | 359 s (228 to 468) | 23 s (0.8%) | 0.998 (no difference) |
| 2 | gate | 12 | 5 stale | $1.63 | $0.40 + $0.27 | 41.4% | $0.135 | 472 s | 387 s (316 to 471) | 0 s | 1.016 (no difference) |
| 2 | both | 9 | 0 | $1.21 | $0.30 + $0.00 | 24.6% | $0.134 | 576 s | 457 s (377 to 575) | 130 s (4.5%) | 1.150 (no difference) |
| 3 | none (left out) | 10 | 3 merge conflicts, 1 check failed | $1.63 | $0.31 + $0.39 | 42.6% | $0.163 | 414 s | 271 s (223 to 413) | 0 s | 0.990 (no difference) |
| 3 | claims | 10 | 0 | $1.29 | $0.35 + $0.00 | 26.9% | $0.129 | 647 s | 496 s (270 to 646) | 308 s (10.7%) | 1.012 (no difference) |
| 3 | gate | 11 | 4 stale | $1.87 | $0.42 + $0.57 | 52.9% | $0.170 | 402 s | 345 s (259 to 401) | 0 s | 1.016 (no difference) |
| 3 | both | 16 | 1 unclaimed | $1.96 | $0.35 + $0.11 | 23.6% | $0.122 | 382 s | 329 s (262 to 381) | 104 s (3.6%) | 1.018 (no difference) |
| 4 | none | 16 | 5 merge conflicts | $2.07 | $0.42 + $0.42 | 40.7% | $0.129 | 405 s | 301 s (198 to 404) | 0 s | 1.011 (no difference) |

### Per arm, mean over the counted cells (range)

| arm | cells (seeds) | wasted share | landed | collisions (conflicts + stale) | $ per landed change | spent | cell wall time | blocked share |
|---|---|---|---|---|---|---|---|---|
| none | 3 (1, 2, 4) | **39% (32% to 46%)** | 15.3 (13 to 17) | 4.7 (4 to 5) | $0.127 ($0.121 to $0.130) | $1.95 | 363 s (304 s to 405 s) | 0.0% (0.0% to 0.0%) |
| claims | 3 (1, 2, 3) | **20% (16% to 27%)** | 17.3 (10 to 22) | 0 (0 to 0) | $0.107 ($0.095 to $0.129) | $1.78 | 544 s (469 s to 647 s) | 6.7% (0.8% to 10.7%) |
| gate | 3 (1, 2, 3) | **44% (38% to 53%)** | 14.3 (11 to 20) | 4.7 (4 to 5) | $0.137 ($0.105 to $0.170) | $1.87 | 493 s (402 s to 604 s) | 0.0% (0.0% to 0.0%) |
| both | 3 (1, 2, 3) | **20% (13% to 25%)** | 17 (9 to 26) | 0 (0 to 0) | $0.114 ($0.087 to $0.134) | $1.81 | 517 s (382 s to 593 s) | 3.4% (2.1% to 4.5%) |

### Reading N=4

- **The same pattern as N=8, at a smaller scale.** Wasted share was
  none 39% against claims 20%, and gate 44% against both 20%; the ranges
  do not overlap (13% to 27% with claims, 32% to 53% without). With four
  agents there are fewer collisions (about 5 per cell without claims,
  against 10 to 14 at N=8), and claims removed all of them.
- **Cost per landed change is lower with claims at N=4 too**: claims
  $0.107 against none $0.127, both $0.114 against gate $0.137, with
  overlapping ranges.
- **Here claims ran longer.** At N=4 the claims cells took 544 s against
  none's 363 s, and both took 517 s against gate's 493 s: agents with
  claims worked longer before the Stop hook let them go. At N=8 the
  wall times were about equal. Agents waited for claims for 1% to 11% of
  their budget.
- **Landings vary a lot between seeds.** claims landed 10 to 22 changes,
  both 9 to 26; the means (claims 17.3 against none 15.3, both 17 against
  gate 14.3) are close.
- **Speed.** No N=4 bench left the noise floor.

## Run 2 against its pre-registration

The verdict rule asks whether, with the run-1 defects fixed, claims cut
the spend wasted per landed change: "supported" needs P2 and P3 to hold
for both pairs at N=8 with at least two cells per arm, and no
counts-against rule of P1 to P4 to fire. With three counted cells per arm
at both sizes the scorer gives **supported**, and every one of the seven
predictions held.

| prediction | N=8 | N=4 | verdict |
|---|---|---|---|
| P1 fewer collisions with claims | claims 0.3 against none 10.3; both 0 against gate 13.3 (clear: ranges do not overlap) | claims 0 against none 4.7; both 0 against gate 4.7 (clear) | held |
| P2 lower wasted share with claims | claims 23% against none 48%; both 22% against gate 48% (clear) | claims 20% against none 39%; both 20% against gate 44% (clear) | held |
| P3 lower cost per landed change with claims, at N=8 | claims $0.136 against none $0.149; both $0.138 against gate $0.176 (ranges overlap) | | held |
| P4 no fewer landings with claims, at N=8 | claims 28.7 against 23.3; both 23.7 against 22 | | held |
| P5 at least 1.5 landings per agent at N=4 | | every counted cell 2.25 to 6.5 | held |
| P6 no broken trunk in the gated arms | 0 | 0 | held |
| P7 blocked share at most 0.20 | claims 8.0%, both 5.7% | claims 6.7%, both 3.4% | held |

"Clear" means the ranges over seeds do not overlap; it is reported and
does not change a verdict. The full checks, values and rules are in
`run2/vs_prereg.json`; the summary with means and ranges is
`run2/summary.json`.

With the two left-out `none` cells counted as well (four cells for `none`
at each size), `none` wastes 46% at N=8 and 40% at N=4, every prediction
still holds, and the verdict is the same.

## Run 2: cells set aside

- **`pilot-r2v1-none-n8-sonnet-s1-stophook-loop`** (in `pilots/cells/`).
  The first run-2 cell, on harness version 2. The Stop hook sent agents
  that had nothing left to do back to work again and again (180 nudges,
  up to 35 for one agent) until Claude Code's own limit ended them, and the
  idle turns showed up as 2.24 of the cell's 2.67 wasted dollars. The hook
  now lets an agent stop after two nudges in a row with no landing attempt
  of its own (amendment 1). Replayed on this cell's times, that rule would
  have kept 23 of its 26 landings with 32 nudges.
- **`r2-claims-n8-sonnet-s1` on harness version 2**: stopped by hand once
  the loop was understood; never exported.
- **`r2-gate-n8-sonnet-s1`, first attempt**: the laptop's disk filled
  (other jobs and this cell's eight built worktrees, about 770 MB each)
  about two minutes into the budget, the agents' transcripts could not be
  written and the harness died. It was never exported, and gate seed 1 was
  rerun after both. The runner then waited for 15 GB free before each cell.
- **`r2-gate-n4-sonnet-s2`, first attempt**: the laptop rebooted six
  minutes into the cell. It was never exported and was rerun, in its
  place in the order, on the rebuilt, byte-identical binaries.
- **`r2-none-n8-sonnet-s3` and `r2-none-n4-sonnet-s3`** (exported, marked
  `excluded` in their rows and listed under `cells_left_out`). In each, one
  agent (a2 both times) ran `pkill -f check.sh` in the middle of the cell.
  `pkill -f` matches whole command lines, and every agent's Claude Code
  process carries its prompt, which names `check.sh`, on its command line,
  so the command ended the other agents (7 of 8 at N=8, 3 of 4 at N=4,
  exit 143) and, at N=4, the harness's own check of a landing in
  progress, which was then recorded as a failed check. The agents share
  one process table, so one agent could stop the others: a gap in the
  harness's isolation, not an outcome of coordination. No agent in any
  other run-2 cell ran `kill`, `pkill` or `killall`. The pre-registered
  exclusion rule names only memory aborts, usage limits and API errors;
  leaving these two cells out is a judgement made after the fact, stated
  here, and `none` was rerun at each size with the next unused seed (4).
  Counted anyway, they change no verdict (above). These two cells were
  first described as killed from outside the harness; the transcripts
  showed the agent's command.

## Run 2 limits

- **Three cells per arm at each size.** The arms' ranges do not overlap on
  wasted share, but three cells is still a small sample.
- **Agents are not isolated from each other's processes.** One agent's
  `pkill` ended the others in two cells (above). A later harness should
  keep the prompt off the command line or run each agent as its own user.
- **Agents still stop before the budget.** The Stop hook lets an agent go
  after two idle nudges, and most agents stopped 4 to 8 minutes into 12
  (198 to 721 s over all counted agents). The cells measure the work agents
  chose to do, not a full 12 minutes of it.
- **The task is narrow**, as in run 1: most agents went to the same few
  functions in `xdiff/`.
- **A busy laptop.** Other jobs ran throughout. The gate N=8 seed-1 rerun
  reached macOS's critical memory pressure (level 4) with 5 GB of swap; no
  agent was stopped for it and its final check passed. Between cells the
  runner waited for normal memory pressure, sometimes for an hour.
- **Spend is an estimate**: list prices times token counts, not an invoice.

## What changed between run 1 and run 2, and why

Run 2 is not an independent replication of run 1. Its product and harness
changes were made after reading run 1's results and every transcript of the
`claims` and `both` cells, and its predictions
(`prereg_run2.json`) were committed before any run-2 cell ran. Run 1's
sections above are kept as they were written.

### What the run-1 transcripts showed

- **`dibs call` never worked for an agent.** Every `dibs call` and
  `dibs map` an agent ran failed with "cannot reach simon ... response too
  big": the full map of the lab is about 55 MB of JSON and the client read
  answers into a 10 MB string. Agents got claims only through the edit
  hook's auto-claim, one edit at a time, after they had already decided
  what to change.
- **Grants named a stale trunk.** The plain merges of the arms without a
  gate moved the cell trunk behind simon's back. simon never noticed, so a
  claim was granted on a trunk several landings old, and a granted agent
  edited an old copy of the function (run 1, `claims` N=4: a1 took
  `xdl_hash_record_with_whitespace` after a0 landed it, and conflicted).
- **A denial gave nothing to do next.** The hook after a shell command said
  only "undo"; the edit hook's suggestions were header macros and types in
  other files. Denied agents that had edited anyway reverted their work and
  stopped (run 1, `both` N=4 a1; `claims` N=8 a1 and a6).
- **Agents stopped early.** The prompt asked for "one or two correct
  improvements" and the harness merged each branch when the agent
  stopped; agents stopped after one change, 42 to 154 s into 720 s. A cell
  measured one change per agent, not the cost of working together.
- **The "plain Git" arms were not plain.** The lab's `trunk.git` carries
  `* merge=dibs` in `info/attributes`, and its config points that driver at
  the dibs entity merge. Every worktree shares both, so the harness's plain
  `git merge` in run 1's `none` and `claims` arms went through the entity
  merge too. Run 1's `none` and `claims` conflict counts are entity-merge
  conflicts, not line-merge conflicts. Replaying those merges with Git's
  line merge gives the same conflict count in every run-1 cell
  (`line_merge_replay.json`), so this changed none of run 1's conflict
  counts.

### Product changes (all on `main` before run 2)

| commit | change |
|---|---|
| `7440276` | dibs reads answers of any size (up to 1 GB) and asks simon for only the map entries it needs (`name=`, `held=`) |
| `7aa1dc0` | simon follows a trunk that moved outside the gate before it grants a claim or answers the map, and logs `trunk.moved` |
| `9554fa6` | a denial ranks free functions in the same file first, then the same directory |
| `c3a7735` | a grant is tied to the trunk: `dibs call` names granted functions that changed on the trunk since the worktree last met it and syncs first; the edit hook refuses an edit to an old copy; denials say exactly what to run next; `dibs call --wait` queues; `dibs land` syncs after landing |
| `91f7f9b` | `docs/PROTOCOL.md` states the grant, denial, wait and map rules |

### Harness changes (HARNESS_VERSION 3)

- One task text for every arm: work in rounds (change, check, `land`,
  next) for the whole budget. Only the short coordination section differs
  by arm, and `none` has none.
- Every arm has `land` and `sync`. With a gate they are `dibs land` and
  `dibs sync`. Without one, `land` merges the branch into the trunk with
  Git's line merge, runs the quick check on the merged trunk and reverts it
  if the check fails (the change goes back to the agent as uncommitted
  edits); `sync` is a line-merge `git merge` (`none`) or `dibs sync`
  (`claims`). In `claims` a landing gives back the agent's claims, as the
  gate does.
- Plain merges force `git merge-file` over the lab's dibs attribute.
- A Stop hook sends an agent that ends its turn with more than a minute
  left back to work, in the same words in every arm. It lets the agent stop
  once two nudges in a row have brought no landing attempt from it. That
  cap came after the first run-2 cell (harness version 2), where agents
  with nothing left to do were nudged up to 35 times each and the idle
  turns counted as wasted spend; the cell is kept as a pilot and the change
  is recorded in `prereg_run2_amendment1.json`, committed before the cells
  that count.
- At the budget an agent is stopped and nothing more is landed for it. A
  landing already under way finishes; one still waiting in line is
  dropped, as in simon's gate.
- Cost is list prices times exact token counts from Claude Code's
  partial-message usage events, for every agent (a stopped agent never
  writes the reported total, and the per-turn counts in the plain stream
  undercount output about sevenfold).
- Wasted spend is counted per landing: the spend after an agent's last
  successful landing, plus the spend from each failed landing attempt to
  that agent's next success. Run 1 counted an agent's whole spend as wasted
  when nothing of its reached the trunk.

### What comparing the two runs can and cannot say

Run 2 changed the product, the task text, how changes reach the trunk, how
long agents work and how waste is counted, all at once. Its numbers
therefore cannot be set beside run 1's to measure any one fix: run 1's
none N=8 wasted 54.8% by the old rule and run 2's none N=8 wasted 52% by
the new one, and the two figures count different things. What run 2 can
say is how the four arms compare with each other on the fixed product,
under one harness and one build, which is what its pre-registration asks.

# Run 3

Run 3 is run 2's design at sixteen agents: the same task, the same four
arms, three seeds per arm, the same 12 minute budget, the same model, and
the same `dibs` and `simon` binaries as run 2. Its predictions and scoring
rule are in [`prereg_run3.json`](prereg_run3.json), recorded before any
sixteen-agent cell ran. The scored result is
[`run3/summary.json`](run3/summary.json) and
[`run3/vs_prereg.json`](run3/vs_prereg.json).

## Run 3 results at N=16

Mean of three runs, with the lowest and highest run.

| Arm | Wasted share | Spend per landed change | Landed changes | Blocked share of agent time |
| --- | ---: | ---: | ---: | ---: |
| Plain Git | 57% (55% to 61%) | $0.21 ($0.19 to $0.24) | 23 (19 to 25) | 0% |
| Claims only | 16% (13% to 19%) | $0.20 ($0.19 to $0.21) | 25.3 (23 to 27) | 11.5% (7.3% to 17.8%) |
| Gate only | 72% (64% to 83%) | $0.42 ($0.24 to $0.76) | 14.3 (3 to 21) | 0% |
| Claims and the gate | 23% (18% to 28%) | $0.21 ($0.17 to $0.25) | 22 (21 to 24) | 11.2% (9.8% to 13.7%) |

All eight predictions held and the verdict under the rule written down
first is "supported". The trunk was never broken in any cell.

### Reading run 3

- The pattern of run 2 repeats at twice the team size. Claims cut the
  wasted share; the gate without claims does not, because overlaps turn
  into rejected landings that agents redo.
- Plain Git wasted more at sixteen agents (57%) than at eight in run 2
  (48%), which is what the plan predicted. With claims and the gate the
  share stayed about where it was (23% against 22%).
- No speedup showed. The mean measured speedup of the code sits between
  0.93x and 1.01x in every arm.
- Claims did not land more changes than plain Git by a clear margin, and
  the cost of a landed change is about the same in three of the four arms.
  What claims changed is how much of the spend went to work that was
  thrown away.

### What to hold against run 3

- **One change from run 2's harness.** The pilot cell
  (`pilots/cells/pilot-r3-none-n16-sonnet-s1-pkill`) ended when one agent
  ran `pkill -f check.sh`, which matched the other agents' command lines
  because the prompt was on them. Amendment 1
  ([`prereg_run3_amendment1.json`](prereg_run3_amendment1.json)) moved the
  prompt to standard input (harness version 4) before any counted cell
  ran. Run 2 ran on harness version 3, so the two runs differ in that one
  respect.
- **One gate-only cell is an outlier.** `r3-gate-n16-sonnet-s2` landed 3
  changes where the other two gate-only cells landed 21 and 19. Every
  agent in it ran to its budget, so the rule keeps it. Two things were
  unusual about it: one agent ran `pkill -f "until grep"`, which can end
  other agents' waiting shell loops, and the laptop was also running a
  browser test scan and a second coding agent for the site during that
  cell. Without that cell the gate-only wasted share is 66% (64% and 68%),
  spend per landed change is $0.25, and no prediction changes.
- **The laptop was shared.** From the fourth cell on, the same 8 GB
  laptop was also building and testing the website. Landed changes do not
  drop in those cells apart from the one above, but the run was not on a
  quiet machine and the write-up says so.
- **Kill commands.** No agent's Claude Code process was ended by another
  agent's signal in any counted cell. The other kill commands in the
  transcripts are `kill -0` probes of an agent's own background process.
- One task, one model, one machine. Three runs per arm is enough to see
  ranges that do not touch; it is not enough for a confidence interval.
