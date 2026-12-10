# collide

Put N coding agents on one repository at once and count the wreckage.

`collide` runs one cell of the DIBS experiment. A cell is one arm, N headless
Claude Code agents, one model, one time budget and one seed. Every agent gets
the same job on its own worktree of the [xdiff lab](../lab/README.md): make
Git's `xdiff` faster without changing a byte of output. The cell records what
happened as it went. That covers every claim, denied edit, merge, conflict,
broken trunk, landing, token and micro-dollar. At the end the harness checks
and benchmarks the final trunk.

`experiment-harness` `multi-agent` `claude-code` `git` `coordination` `python` `stdlib-only`

## The four arms

Two switches, so each one can be measured on its own. This is harness
version 2, used from run 2 of the experiment on; run 1 used version 1
(the differences are at the end of this section).

| arm      | claims (simon + editor hooks) | `land` | `sync` |
|----------|-------------------------------|--------|--------|
| `none`   | no | the harness merges the branch into the trunk with Git's line merge, runs the quick check on the merged trunk, and reverts it if the check fails | `git merge` of the trunk, line merge |
| `claims` | yes: `dibs hook pre-edit --auto-claim` before every Edit, Write and MultiEdit, and `dibs hook post-command --auto-claim` after every shell command (simon runs with `--no-gate`) | as in `none`, and the agent's claims are given back | `dibs sync` |
| `gate`   | no (simon runs with `--no-claims`) | `dibs land`: simon merges onto the trunk and runs the check before the trunk moves | `dibs sync` |
| `both`   | yes | `dibs land` through the gate | `dibs sync` |

Every agent has `land` and `sync` on its PATH, and every agent gets the same
task text: work in rounds (change, check, `land -m "..."`, next) for the
whole budget. Only a short coordination section differs by arm, and `none`
has none ([collide/prompt.py](collide/prompt.py)). The task paraphrases the
public instruction of Replit's OptimizationBench task
`git-history-change-summary` (tag `optimbench-v1.0.0`). A Stop hook
([collide/stophook.py](collide/stophook.py)) sends an agent that ends its
turn with more than a minute left back to work, in the same words in every
arm. It lets an agent stop once two nudges in a row have brought no landing
attempt from it, counted in the same event logs the ledger reads; without
that cap the first run-2 cell nudged agents with nothing left to do up to 35
times each. At the budget the agent is stopped; nothing more is landed for it.

The lab's `trunk.git` sends every file to the dibs entity merge through
`info/attributes`, and every worktree shares that. Plain merges therefore
override the driver with `git merge-file` (`gitops.LINE_MERGE`), and the
`none` agents get the same override in their environment.

What counts as what:

- **landing attempt**: a `land.landed` or `land.rejected` from the gate, or a
  `land.plain` from the harness. A request with nothing to land is not one.
- **conflict**: a landing turned down as `merge_conflict`.
- **trunk broken**: a plain landing that went in and then failed the check.
  The harness reverts it and hands the change back to the agent as
  uncommitted edits on the new trunk.
- **wasted**: per agent, the spend after its last successful landing (or all
  of it, if it never landed), plus the spend from each failed attempt to its
  next successful landing. Overlaps count once
  ([collide/ledger.py](collide/ledger.py)).
- **cost**: list prices times exact token counts, for every agent. The
  counts come from the `message_delta` events of
  `--include-partial-messages`; without them the stream undercounts output
  about sevenfold, and an agent stopped at the budget never writes Claude
  Code's reported total.
- **blocked time**: from a `claim.denied` or `edit.blocked` until that agent's
  next `claim.granted`, or until it stopped.

Version 1 (run 1) differed: the prompt asked for "one or two correct
improvements", the harness merged or landed each agent's leftovers when it
stopped, plain merges went through the lab's entity merge driver by
accident, cost was Claude Code's reported total, and an agent's whole spend
was wasted when nothing of its reached the trunk.

## Run it

You need the lab (`experiments/collide/lab/setup.sh`), `dibs`, simon, `uv`,
and for real cells the `claude` CLI.

```sh
cargo build -j 4 --release -p dibs-cli
(cd simon && go build -o simon ./cmd/simon)
cd experiments/collide/harness
```

A dry run uses scripted agents and calls no model. It is the way to test the
pipeline. The fake agents work in rounds until the budget, so give them a
short one:

```sh
for arm in none claims gate both; do
  uv run --no-project python -m collide run --arm $arm --agents 4 --dry-run --seed 1 --budget-min 2 --bench-runs 0
done
```

A real cell, with Sonnet, 12 minutes per agent. **This spends model quota.**
Run the four arms at N=4 first, then at N=8:

```sh
for n in 4 8; do
  for arm in none claims gate both; do
    uv run --no-project python -m collide run --arm $arm --agents $n --model sonnet --budget-min 12 --seed 1
  done
done
```

Run 2 of the experiment ran the cells in the order written in
`results/collide/prereg_run2.json`, then exported and scored them:

```sh
uv run --no-project python -m collide.export --dest ../../../results/collide/run2 --simon <simon> ../../../runs/collide/<cell> ...
uv run --no-project python -m collide.run2
```

`--effort` sets the agents' effort (default `high`). `--no-stop-hook` leaves
the Stop hook out.
`--max-usd-per-agent 5` passes a spending cap to `claude --max-budget-usd`.
`--check full` makes every merge and landing run the upstream tests too, which
is slower. `--bench-runs 0` and `--no-final-check` skip the end of cell
measurements. `collide run --help` lists the rest.

Unit tests need no lab, no simon and no model:

```sh
uv run --no-project python -m unittest discover -s tests
```

## What a cell leaves behind

`runs/collide/<run-id>/`, where the run id defaults to
`<arm>-n<N>-<model>-s<seed>-<UTC time>`:

| file | what |
|------|------|
| `events.jsonl` | every event in PROTOCOL section 8 format, the harness's and simon's merged by time and renumbered. The web Compare view replays it. Dry runs mark every agent event `scripted: true`. |
| `summary.json` | the numbers: landed changes, failed attempts by reason, conflicts, check failures, claim denials, blocked edits, blocked time, tokens, `micro_usd_spent`, `micro_usd_wasted` (tail and redo), spend per landed change, agents left with unlanded work, wall time, final trunk commit, final check, final bench, and one row per agent |
| `meta.json` | provenance: the harness and prompt versions, the command, repository commit and dirty flag, dibs and simon paths, versions, SHA-256 and arguments, the `land` and `sync` scripts, `claude --version`, the lab baseline, the full prompt, the hook, the price table and its source |
| `simon-events.jsonl`, `receipts.jsonl` | simon's raw log and its signed receipts, untouched (arms with simon) |
| `agents/<name>/` | `stream.jsonl` (the agent's stream-json transcript, without the text deltas), `cost_series.json` (running cost and landing attempts), `stderr.log`, `command.json`, `prompt.txt` and `settings.json` (attribution and auto-memory off, plus the hook in arms with claims) |
| `logs/` | simon, worktree creation, every merge check, the final check and the bench |

## How it works

```
 collide run
   |
   |-- cell/<run-id> branch in the lab's trunk.git, at the lab baseline
   |-- N worktrees (new-worktree.sh, build outputs already warm)
   |-- simon --trunk cell/<run-id> [--no-claims | --no-gate]     (not in arm none)
   |
   |-- N x claude -p --output-format stream-json --include-partial-messages ...
   |      |                                       or the scripted fake agent
   |      |  Stop hook: back to work while > 60 s left, until 2 idle nudges (every arm)
   |      |  PreToolUse hook: dibs hook pre-edit --auto-claim    (claims, both)
   |      |  PostToolUse hook on Bash: dibs hook post-command    (claims, both)
   |      |  land, sync on PATH: dibs land / dibs sync           (gate, both)
   |      |                      harness landing service         (none, claims)
   |      '--> stream.jsonl --> Meter: exact tokens, cost series --> POST /v1/cost
   |
   |-- time budget: SIGTERM to the agent's process group, SIGKILL 15 s later
   |-- memory: macOS pressure sampled every 5 s; 30 s at critical stops the cell
   |-- landings under way finish; nothing new is landed
   |
   '-- full check and bench.sh on the final trunk, then events, meta, summary
```

The modules, all standard library:

- [cell.py](collide/cell.py) runs a cell: setup, the landing service, launch, supervision, summary.
- [stream.py](collide/stream.py) reads Claude Code stream-json: one usage record per message id, completed by the `message_delta` events, and counts of what the hooks said.
- [ledger.py](collide/ledger.py) turns an agent's running cost and its landing attempts into spend per landing and wasted spend.
- [prices.py](collide/prices.py) holds the list prices the cost is computed from.
- [gitops.py](collide/gitops.py) holds the lab plumbing, the plain Git merge with the line-merge override, and handing a reverted change back.
- [landclient.py](collide/landclient.py) is `land` in the arms without a gate; [stophook.py](collide/stophook.py) is the Stop hook. Both run under any Python 3.9 or later.
- [events.py](collide/events.py) writes events and merges the two logs.
- [fake_agent.py](collide/fake_agent.py) is the dry run's agent. It makes real edits in rounds and goes through the real hook, `land` and `sync`. Agents 0 and 1 (and 4 and 5) aim at the same function in their first round on purpose. Agent 3 writes a line that does not compile in its first round.
- [prompt.py](collide/prompt.py) holds the task and the coordination notes.
- [export.py](collide/export.py) copies finished cells to `results/collide`, rewrites machine paths, runs `simon check-trace` on every trace and keeps the table of cells.
- [run2.py](collide/run2.py) aggregates run 2 by arm and N and scores it against `results/collide/prereg_run2.json`.

## Limits, stated plainly

- **Dry run numbers are simulated.** The fake agents' token counts and costs
  are made up. Their edits are real comment lines, which change no speed. A
  dry run proves the pipeline, not a result. Every dry run file says
  `simulated` and `scripted`.
- **One seed is one sample.** A cell at N=4 has four agents and a handful of
  merges. Differences between arms need repeats before they mean much.
- **Agents are not fully isolated from the machine.** Each `claude` runs with
  `--setting-sources project,local --strict-mcp-config --no-session-persistence
  --effort high` and a settings file that turns off auto-memory and commit
  attribution. It gets no user settings, user hooks or MCP servers, none of the
  environment of the session that started the harness, and no API key (it runs
  on the signed-in plan). It commits under its own name. Claude Code may still
  read the user's own `CLAUDE.md`. That is the same in every arm, but it is
  there. `--bare` and `--safe-mode` would remove it and would also remove the
  dibs hook, so they are not used.
- **Effort and wording matter more than they look.** In the first real cell,
  run at the default effort with a prompt that said "about 12 minutes" and
  "rather than many risky ones", three of four Sonnet agents stopped within
  ten seconds without a change. That cell was stopped and kept only as a pilot.
  The prompt now says to use the whole time and try another idea when one
  fails, and agents run at `--effort high`.
- **The claims arm lands with plain merges.** It measures what claims alone
  change. Anything that slips past the claims, such as two edits to coupled
  functions, still meets `git merge` and the check after the fact.
- **Work in progress at the budget is lost.** That is the point of counting
  it as waste, and it is the same in every arm.
- **Gate checks are serial.** Every landing waits for the quick check of the
  ones before it (about 35 seconds each on the lab machine), and so does every
  plain landing. `queue_wait_ms` on each `land.*` event shows the gate's wait.
- **The lab is not the official judge.** See the lab README.

MIT licensed, like the rest of the repository.
