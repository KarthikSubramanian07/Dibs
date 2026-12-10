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

Two switches, so each one can be measured on its own:

| arm      | claims (simon + editor hook) | how work reaches the trunk |
|----------|------------------------------|----------------------------|
| `none`   | no                           | plain `git merge` in the order agents finish; the check runs after the merge and a failure is reverted |
| `claims` | yes: `dibs hook pre-edit --auto-claim` before every Edit, Write and MultiEdit, and `dibs hook post-command --auto-claim` after every shell command | plain `git merge`, exactly as in `none` (simon runs with `--no-gate`) |
| `gate`   | no (simon runs with `--no-claims`) | `dibs land`: simon merges onto the trunk and runs the check before the trunk moves |
| `both`   | yes                          | `dibs land` through the gate |

The task text is the same in every arm. Only a short coordination section of
at most seven lines differs, and the `none` arm has none
([collide/prompt.py](collide/prompt.py)). The task paraphrases the public
instruction of Replit's OptimizationBench task `git-history-change-summary`
(tag `optimbench-v1.0.0`).

What counts as what:

- **conflict**: a plain `git merge` that stops on a conflict (the branch is
  abandoned), or a landing the gate rejects as `merge_conflict`.
- **trunk broken**: a plain merge that went in and then failed the check. The
  harness reverts it with a revert commit.
- **rejected landing**: any `land.rejected` from the gate, split by reason
  (`stale`, `merge_conflict`, `check_failed`, `unclaimed`).
- **wasted**: the whole spend of an agent with nothing on the trunk at the end.
  That is coarse on purpose, because a partial credit rule would be a choice
  made after seeing the data.
- **blocked time**: from a `claim.denied` or `edit.blocked` until that agent's
  next `claim.granted`, or until it stopped. simon's own `blocked_ms`, which
  only counts waits that ended in a grant, is reported next to it.

## Run it

You need the lab (`experiments/collide/lab/setup.sh`), `dibs`, simon, `uv`,
and for real cells the `claude` CLI.

```sh
cargo build -j 4 --release -p dibs-cli
(cd simon && go build -o simon ./cmd/simon)
cd experiments/collide/harness
```

A dry run uses scripted agents and calls no model. It is the way to test the
pipeline. It takes about four minutes per arm at N=4, plus the final check and
bench:

```sh
for arm in none claims gate both; do
  uv run --no-project python -m collide run --arm $arm --agents 4 --dry-run --seed 1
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

`--effort` sets the agents' effort (default `high`).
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
| `summary.json` | the numbers: landed changes, conflicts, rejected landings by reason, check failures, claim denials, blocked edits, blocked time, tokens, `micro_usd_spent`, `micro_usd_wasted`, wall time, final trunk commit, final check, final bench, and one row per agent |
| `meta.json` | provenance: the command, repository commit and dirty flag, dibs and simon versions and arguments, `claude --version`, the lab baseline, the full prompt, the hook, the price table and its source |
| `simon-events.jsonl`, `receipts.jsonl` | simon's raw log and its signed receipts, untouched (arms with simon) |
| `agents/<name>/` | `stream.jsonl` (the agent's whole stream-json transcript), `stderr.log`, `command.json`, `prompt.txt` and `settings.json` (attribution and auto-memory off, plus the hook in arms with claims) |
| `logs/` | simon, worktree creation, every merge check, the final check and the bench |

## How it works

```
 collide run
   |
   |-- cell/<run-id> branch in the lab's trunk.git, at the lab baseline
   |-- N worktrees (new-worktree.sh, build outputs already warm)
   |-- simon --trunk cell/<run-id> [--no-claims | --no-gate]     (not in arm none)
   |
   |-- N x claude -p --output-format stream-json ...    or the scripted fake agent
   |      |  PreToolUse hook: dibs hook pre-edit --auto-claim   (claims, both)
   |      |  PostToolUse hook on Bash: dibs hook post-command   (claims, both)
   |      |  dibs land / dibs sync                              (gate, both)
   |      '--> stream.jsonl --> Meter: tokens, cost, denials --> POST /v1/cost
   |
   |-- time budget: SIGTERM to the agent's process group, SIGKILL 15 s later
   |-- memory: macOS pressure sampled every 5 s; 30 s at critical stops the cell
   |
   |-- as each agent finishes, one at a time, in finishing order:
   |      none, claims: commit leftovers, git merge into cell/<run-id>,
   |                    quick check, revert on failure
   |      gate, both:   dibs land whatever was not landed yet (one sync and
   |                    one retry on stale or merge_conflict); a commit the
   |                    gate already turned away is not sent again
   |
   '-- full check and bench.sh on the final trunk, then events, meta, summary
```

The modules, all standard library:

- [cell.py](collide/cell.py) runs a cell: setup, launch, supervision, finishing order, summary.
- [stream.py](collide/stream.py) reads Claude Code stream-json. It counts each message id once, because Claude Code prints one line per content block with the same usage. The result line's usage and `total_cost_usd` replace the running sums when they arrive.
- [prices.py](collide/prices.py) estimates cost only when an agent was killed before its result line. Every estimate is labeled `estimated` in `summary.json`.
- [gitops.py](collide/gitops.py) holds the lab plumbing and the plain Git merge.
- [events.py](collide/events.py) writes events and merges the two logs.
- [fake_agent.py](collide/fake_agent.py) is the dry run's agent. It makes real edits and goes through the real hook, `dibs land` and `dibs sync`. Agents 0 and 1 (and 4 and 5) aim at the same function on purpose. Agent 3 writes a line that does not compile.
- [prompt.py](collide/prompt.py) holds the task and the coordination notes.
- [export.py](collide/export.py) copies finished cells to `results/collide`, rewrites machine paths, runs `simon check-trace` on every trace and keeps the table of cells.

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
- **The claims arm ends with plain merges.** It measures what claims alone
  change. Anything that slips past the claims, such as two edits to coupled
  functions, still meets `git merge` and the check after the fact.
- **The harness lands leftovers.** In the gate arms, work an agent did not land
  before its time ran out gets one landing from the harness. A model that ran
  out of time mid-edit can therefore still land a finished commit.
- **Gate checks are serial.** Every landing waits for the quick check of the
  ones before it (about 35 seconds each on the lab machine). `queue_wait_ms` on
  each `land.*` event shows that wait.
- **The lab is not the official judge.** See the lab README.

MIT licensed, like the rest of the repository.
