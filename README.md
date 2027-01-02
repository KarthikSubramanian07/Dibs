# dibs

**What comes after Git.** Git was built for teams of humans. Dibs is built for teams of agents.

[![ci](https://github.com/KarthikSubramanian07/Dibs/actions/workflows/ci.yml/badge.svg)](https://github.com/KarthikSubramanian07/Dibs/actions/workflows/ci.yml)
[![live demo](https://img.shields.io/badge/live-dibs--vc.replit.app-1f3bff)](https://dibs-vc.replit.app)
[![license: MIT](https://img.shields.io/badge/license-MIT-111111)](LICENSE)

| | |
| --- | --- |
| **48% to 22%** | Share of spend wasted by eight real agents on one task, without dibs and with it. Three runs per arm, predictions written down first, and the two ranges do not overlap (39% to 54% against 18% to 24%). [Run 2](results/collide/run2/summary.json) |
| **57% to 23%** | The same experiment at sixteen agents: plain Git wasted 55% to 61% of the spend, claims with the gate 18% to 28%. Three runs per arm, predictions written down first. [Run 3](results/collide/run3/summary.json) |
| **95.9%** | Of real merge conflicts were two changes to the same function, across 1,176,290 merges replayed from 113 open source codebases. [Replay](results/replay/fleet/summary.json) |
| **955,818** | Distinct states explored by the model checker on a small-bounds version of the protocol, with every safety property holding and all 6 protocols broken on purpose caught. [TLA+](results/tla/summary.json) |
| **In your browser** | Every receipt is signed and hash-chained, and the site verifies the ledger itself in WebAssembly. Change one number and it stops verifying. [Try it](https://dibs-vc.replit.app/receipts) |

```mermaid
sequenceDiagram
  participant A as agent ann
  participant B as agent bob
  participant S as simon
  participant T as Git trunk
  A->>S: dibs on the function price
  S-->>A: yours, lease 2m
  B->>S: dibs on the function price
  S-->>B: no. ann holds it, tax is free nearby
  B->>S: dibs on the function tax
  S-->>B: yours, lease 2m
  A->>S: land
  S->>T: gate passes (claims, fresh, merges, check), move trunk
  S-->>A: receipt 1, signed and chained
  B->>S: land
  S->>T: gate passes, move trunk
  S-->>B: receipt 2, signed and chained
```

Bob hears "no" before writing a line, not at merge time after the tokens are spent.

Put more agents on one codebase and you do not reliably get more done.
Replit measured it on a Git optimization task: with Claude Opus 5.5, one
agent made the code 1.269x faster for $5.25, and 32 agents made it 1.287x
faster for $202.75
([Replit Frontier, "Throwing Headcount at the Problem", 2026-11-19](https://frontier.replit.com/throwing-headcount-at-the-problem/);
the points are in [`model/data/frontier_headcount.csv`](model/data/frontier_headcount.csv)
and re-checked against the article's chart data by the model script). Thirty
one extra agents bought two hundredths of a speedup at 38.6 times
the bill. Part of that is a task with little left to divide. Part is agents
getting in each other's way: they work in parallel, blind, and find out
about each other at merge time, after the tokens are spent. That second
part is what this project is about.

Git has no concept of dibs. This project adds one. Before an agent edits a
function, it calls dibs on it, and everyone can see who holds what. If
someone already has it, the agent is told who, why, and which functions
nearby are free, before it writes a line. Nothing reaches the trunk until it
passes the gate, which merges the change onto the current trunk and runs
the project's check on the result. Every landing carries a signed,
hash-chained receipt that anyone can verify, in the terminal or in the
browser.

The coordinator is called Simon. The claims are the map. The gate is the
gate. All three run live at [dibs-vc.replit.app](https://dibs-vc.replit.app).

## Why functions

Replaying every merge of more than a hundred open source codebases through
Git, three structured merge engines and dibs gives the reason to claim
functions, and its price:

<!-- numbers:fleet:begin -->
- **95.9% of real merge conflicts were two changes to the same function.** 73,931 of the 77,114 files Git could not merge, in languages dibs parses, across 113 codebases with every merge replayed (95% interval 94.5% to 97.2%, resampling codebases).
- **The cost:** Git merged 74.3% of same-function overlaps cleanly anyway (213,422 of 287,353). A claim would have held each of those up for nothing.
- **Merge engines on the files Git could not merge:** Mergiraf 26.0%, weave 16.8%, dibs 2.9% (of the 173,241 files the recorded merge left conflicted, each engine on every file). Cleaning up after the fact resolves a minority.
- **The corpus:** 1,176,290 two-parent merges extracted from 113 open source codebases (241 listed; 127 dropped, each with its reason in the summary; 1 failed).

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/replay/fleet/conflicts.json`](results/replay/fleet/conflicts.json), [`results/replay/fleet/summary.json`](results/replay/fleet/summary.json) as of commit `921fcfd`. Do not edit by hand.</sub>
<!-- numbers:fleet:end -->

So conflicts live inside functions, which makes the function the right
thing to call dibs on. Most same-function overlaps still merge fine, which
is the price: a claim makes an agent wait more often than strictly needed.
The live experiment below measures that trade.

## Try it

**In the browser:** [dibs-vc.replit.app](https://dibs-vc.replit.app). Call
dibs on a real function next to three scripted bots (labeled as scripts),
watch the gate land it, and verify the receipts in your browser. The
sandbox resets when the server restarts.

**On your machine** (Rust, Go 1.27, Git, Python 3, Perl):

```sh
git clone https://github.com/KarthikSubramanian07/Dibs && cd Dibs
cargo build --release -p dibs-cli
(cd simon && go build -o simon ./cmd/simon)
docs/two-agents.sh
```

[`docs/two-agents.sh`](docs/two-agents.sh) starts `simon` on a throwaway
repository with two agents. Trimmed output:

```
--- bob asks for price too
denied: someone else has dibs
  ann holds shop.py#fn:price: "Round prices to whole cents", 2m00s left
  free nearby: shop.py#fn:tax
--- bob takes tax instead
dibs shop.py#fn:tax for 2m00s, renewed by any request you make
--- both land through the gate
landed  receipt #1  trunk aec0380d9e1b -> 81dae7f9ea93
  body  shop.py#fn:price
  check python3 -c "import shop" passed in 0.1s
landed  receipt #2  trunk 81dae7f9ea93 -> ebfb57542b07
  sig   shop.py#fn:tax
--- the receipts, checked against simon's public key
ok 2 receipts (#1 to #2), chain and signatures check out
```

To run the public demo locally, build the site (`cd web && pnpm install &&
pnpm build`) and start `simon/simon house --port 8080 --web web/dist --dibs
target/release/dibs`.

Agents use the same operations from a shell (`dibs call`, `dibs land`), from
a Claude Code edit hook (`dibs hook pre-edit`), or over MCP at `POST /mcp`.
The contract is [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Results

Every number below is written into this page by
[`web/scripts/readme-numbers.ts`](web/scripts/readme-numbers.ts) from the
file it names, so the page and the files cannot drift apart. Full
definitions and the commands that made each file are in
[docs/RESULTS.md](docs/RESULTS.md); weaknesses are in
[docs/HONESTY.md](docs/HONESTY.md).

### Real agents, with and without dibs

Four arms on the same task: plain Git, claims only, the gate only, and
claims with the gate.

**Run 2** (the headline):

<!-- numbers:collide2:begin -->
Every arm ran 3 times at each team size, on one build, after the fixes that run 1 forced. The predictions were recorded at 2026-12-10T11:56:15Z, before the first cell ([`prereg_run2.json`](results/collide/prereg_run2.json)), and the pre-registered verdict is "supported". Share of spend wasted: the mean over the runs, with the lowest and highest run. Wasted here is what an agent spent on attempts that were turned down, up to its next landing, plus what it spent after its last landing, so these shares are not comparable with run 1.

| Arm | 4 agents | 8 agents |
| --- | ---: | ---: |
| Plain Git | 39% (32% to 46%) | 48% (39% to 54%) |
| Claims only | 20% (16% to 27%) | 23% (20% to 25%) |
| Gate only | 44% (38% to 53%) | 48% (43% to 54%) |
| Claims and the gate | **20%** (13% to 25%) | **22%** (18% to 24%) |

At 8 agents the worst run with claims and the gate (24%) wasted less than the best run of plain Git (39%). No arm made the code faster: the mean measured speedup sits between 0.96x and 1.06x in every arm. 2 cells are left out, each with its reason in the file. One task and one model, at teams of four and eight; run 3 repeats it at sixteen.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/collide/run2/summary.json`](results/collide/run2/summary.json) as of commit `c8c7543`. Do not edit by hand.</sub>
<!-- numbers:collide2:end -->

**Run 3** (the same design and binaries at sixteen agents):

<!-- numbers:collide3:begin -->
Every arm ran 3 times at each team size, on one build, the same binaries as run 2. The predictions were recorded at 2026-12-11T01:25:23Z, before the first cell ([`prereg_run3.json`](results/collide/prereg_run3.json)), and the pre-registered verdict is "supported". Share of spend wasted: the mean over the runs, with the lowest and highest run. Wasted here is what an agent spent on attempts that were turned down, up to its next landing, plus what it spent after its last landing, the same measure as run 2.

| Arm | 16 agents |
| --- | ---: |
| Plain Git | 57% (55% to 61%) |
| Claims only | 16% (13% to 19%) |
| Gate only | 72% (64% to 83%) |
| Claims and the gate | **23%** (18% to 28%) |

At 16 agents the worst run with claims and the gate (28%) wasted less than the best run of plain Git (55%). No arm made the code faster: the mean measured speedup sits between 0.93x and 1.01x in every arm. One task and one model. The harness passes each agent its prompt on standard input here, the one change from run 2, so one agent cannot end the others by name.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/collide/run3/summary.json`](results/collide/run3/summary.json). Do not edit by hand.</sub>
<!-- numbers:collide3:end -->

**Run 1** (the first attempt, one run per cell, kept as it was):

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

Against the predictions written down before the first cell ([`vs_prereg.json`](results/collide/vs_prereg.json)): 2 held, 1 failed, 3 could not be decided.

**Its limits.** One run per cell: a direction, not a size. At four agents the result flips between seeds; run 2 repeats every cell. Claims cost waiting: the blocked column is time agents spent held up by a claim, and every run with claims took longer end to end than plain Git at the same size and seed. No cell made the code measurably faster: all 12 benchmark verdicts read "no difference shown". What dibs changed is whether paid work landed, not how good it was. The run found bugs in dibs and confounds in the harness; they are listed in [`results/collide/README.md`](results/collide/README.md), and these cells ran before the fixes.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/collide/summary.json`](results/collide/summary.json), [`results/collide/vs_prereg.json`](results/collide/vs_prereg.json) as of commit `2bf7524`. Do not edit by hand.</sub>
<!-- numbers:collide:end -->

### Does how the code is wired explain the published speedups?

A separate experiment asked whether a task's code structure predicts how
well a team of agents does on it, against a plan written down first.

<!-- numbers:tasksurface:begin -->
The pre-registered test fails. The prediction was that the task where agents sped up most (NumPy) would have the most independent workloads and Git the fewest. Measured on the code, the two ends are swapped: Git comes first and NumPy last (Spearman -0.8 against the speedups). Git's seven workloads are about 1.2 independent jobs, and every other task's workloads share almost all of their reachable code (1.00 to 1.06 jobs). The headcount ordering does match the prediction, but only because the bigger code bases give each agent more functions to spread edits over; that is a size effect, not workload independence. A runtime check confirms the static picture for Git and shows it overstates sharing for SQLGlot (1.59 jobs at runtime against 1.04 statically), so the static measure is too coarse for large code bases; it does not rescue the prediction for the order it was registered on.

| Task | Functions agents can edit | Team it holds at even odds | Published speedup, 32 agents |
| --- | ---: | ---: | ---: |
| NumPy | 24,292 (24,711 preregistered) | 44 (46 preregistered) | 18.92x |
| SQLite | 6,985 | 25 | 1.52x |
| SQLGlot | 3,191 | 17 | 1.38x |
| Git | 100 | 3 | 1.29x |

Figures after the correction made once the run was over, with the preregistered figure beside each one that moved. The file reports the correction beside the preregistered run, never instead of it.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/tasksurface/summary.json`](results/tasksurface/summary.json), [`results/tasksurface/prereg.json`](results/tasksurface/prereg.json) as of commit `afc2424`. Do not edit by hand.</sub>
<!-- numbers:tasksurface:end -->

### The scaling model

Fitted to Replit's 96 published points (4 tasks, 6 models, team sizes 1, 8,
16 and 32, one run each). Written up in [docs/MODEL.md](docs/MODEL.md).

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

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/model/summary.json`](results/model/summary.json) as of commit `5b6d978`. Do not edit by hand.</sub>
<!-- numbers:model:end -->

### The protocol, model checked

<!-- numbers:tla:begin -->
14 TLC configurations, 6 of them protocols broken on purpose that must each fail the property they target: 14 of 14 showed what they must. The main configuration (3 agents, 3 functions, up to 2 landings) explored 955,818 distinct states. The bounds are small, and the model checks the protocol, not the Go code.

<sub>Written by `web/scripts/readme-numbers.ts` from [`results/tla/summary.json`](results/tla/summary.json) as of commit `211853a`. Do not edit by hand.</sub>
<!-- numbers:tla:end -->

## Where it loses today

- **It makes agents wait.** Most same-function overlaps would have merged
  cleanly under Git, and a claim holds every one of them up. In the live
  run, agents with claims spent real time blocked, and the runs took longer
  end to end.
- **No faster code yet.** Nothing here shows a team of agents producing
  better or faster code with dibs. In the live run, no cell's code got
  measurably faster, with or without it. What changed is how much paid
  work landed.
- **One task, three runs per arm.** Runs 2 and 3 have three runs per arm at
  four, eight and sixteen agents, all on one task, one model and one
  laptop. Run 1, one run per cell, flipped between seeds at four agents.
  No speedup has shown at any size.
- **The task test failed.** How a task's code is wired did not predict the
  published speedups, and the team-size ordering that did match is a size
  effect.
- **The model is no better than a naive guess.** Carrying the 16-agent
  result forward predicts 32 agents as well as any fit, and Amdahl's
  simpler curve fits about as well.
- **As a merge engine, dibs resolves the fewest real conflicts.** Mergiraf
  and weave do better on files Git could not merge. Dibs is built to
  prevent those, not to clean them up.
- **The gate lands one change at a time.** With a slow check, the queue is
  the bottleneck, and that has not been measured at scale.
- **No official benchmark score.** The OptimizationBench judge refused to
  run on a free 4-CPU runner ("requires at least eight available logical
  CPUs"), so nothing here is claimable
  ([48496115771.json](results/bench/48496115771.json)).
- **Not checked for behaviour.** Disjoint functions can still break each
  other (change a signature on one side, add a caller on the other). Only
  the gate's check can catch that, and only if the check covers it.

## What this is not

- **Not a Git replacement.** Storage, history and interchange stay plain
  Git. `simon` moves one branch with `git update-ref`.
- **Not a better merge tool than Mergiraf.** See the numbers above.
- **Not tested at scale.** The largest live run is eight agents on one
  machine. The TLA+ model is checked at small bounds.

More in [docs/HONESTY.md](docs/HONESTY.md).

## Architecture

```mermaid
flowchart LR
  A["agents<br/>shell, edit hook, MCP"] -->|"dibs call / dibs land"| S
  subgraph S["simon (Go)"]
    C["claims and leases"] --> G["the gate<br/>claims, freshness, merge, check"]
    G --> R["receipts<br/>Ed25519, BLAKE3 chain"]
    G --> E["event stream (SSE)"]
  end
  S -->|"exec: index, footprint, merge driver"| D["dibs (Rust)<br/>tree-sitter entities"]
  G -->|"update-ref"| T[("Git trunk")]
  E --> W["web (TypeScript)<br/>map, replays, receipts"]
  R --> W
  V["dibs-receipt (Rust)<br/>compiled to WebAssembly"] --> W
```

**`dibs-core` and `dibs` (Rust).** The entity index parses files with
tree-sitter (C, Python, Rust, Go, JavaScript, TypeScript) and names every
function, type, macro and variable by a stable id such as
`xdiff/xdiffi.c#fn:xdl_recs_cmp`. Footprints and the entity merge are tight
loops over bytes, and tree-sitter's Rust bindings are first class. The CLI
holds the agent commands and the Git merge driver.

**`simon` (Go).** The coordinator: the claim table with leases and a queue,
the gate, the receipt ledger, the event stream, the HTTP API and the MCP
endpoint, and the public house mode. It is a server with many connections,
timers and child processes, and Go makes that one static binary. It never
parses code; it asks `dibs`.

**`dibs-receipt` and `dibs-wasm` (Rust).** The reading side of receipts.
Go signs, Rust verifies, and both must agree on the shared vectors in
[`spec/vectors/`](spec/vectors/README.md). A format only one program can
read is not a format. Compiled to WebAssembly, the same verifier runs in
the browser, so the site checks the ledger instead of trusting the server.

**`web` (TypeScript).** The map, run replays, the receipts ledger, the
results and the model. It runs live against `simon` or replays a recorded
`events.jsonl` through the same reducer. It runs in a browser, so it is
TypeScript.

**`dibs-replay` (Rust) and the corpus extractor (Go).** The extractor walks
a repository's history and records every two-parent merge. `dibs-replay`
runs each merge through Git, Mergiraf, weave and dibs, and measures how
often concurrent topics touch the same file or function.
[`.github/workflows/replay-fleet.yml`](.github/workflows/replay-fleet.yml)
does it for many repositories on GitHub Actions.

**`model` (Python).** The scaling model, fits and bootstrap intervals, with
NumPy and SciPy. Written up in [docs/MODEL.md](docs/MODEL.md).

**`spec/tla` (TLA+).** The safety promises (Exclusive, Claimed, Green,
Live) are about interleavings, and a model checker explores all of them.
Each broken variant must fail, or the property checks nothing.

**`experiments/collide` (Python, standard library only).** The live
experiment: N headless Claude Code agents on one repository, four arms
(plain Git, claims only, gate only, both).

Layout and the landing sequence step by step:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Reproduce everything

Every command in this table was run on this checkout while writing this
page.

| What | Command |
| --- | --- |
| Rust tests | `cargo test --workspace --locked` |
| Go tests | `cd simon && go vet ./... && go test -race ./...` |
| Model tests | `cd model && uv run pytest -q` |
| Web checks and build | `cd web && pnpm install && pnpm check && pnpm build` |
| Fits, prediction, figures | `cd model && uv run python -m dibs_model.report` |
| Agent capacity | `cd model && uv run python -m dibs_model.capacity` |
| Replay summary check | `uv run --project model python -m dibs_model.replay check results/replay/summary.json` |
| TLA+, three fast configurations | `cd spec/tla && ./run.sh Broken_DoubleGrant Broken_SkipCheck Broken_SkipClaims` |
| Live experiment harness, unit tests | `cd experiments/collide/harness && uv run --no-project python -m unittest discover -s tests` |
| The numbers on this page and in docs/RESULTS.md | `cd web && node scripts/readme-numbers.ts` (add `--check` to only compare) |

`report` and `capacity` overwrite the committed files in `results/model/`;
pass `--out <path>` to write somewhere else and compare.

The long runs are documented next to their results, with the exact
commands that produced the committed files: the full TLA+ run
([spec/tla/README.md](spec/tla/README.md), about half an hour on a loaded laptop, needs Java 11+),
the merge replay of one repository
([results/replay/README.md](results/replay/README.md#reproduce), hours),
the replay fleet and the benchmark judge (GitHub Actions workflows started
by hand: [fleet](experiments/replay/fleet/README.md#running-it),
[judge](experiments/bench/README.md#what-the-pipeline-does)), and the live
agent cells ([collide](experiments/collide/harness/README.md#run-it),
which spend model quota). Each result file records the command, the commit
and the date it was made with.

CI runs the Rust, Go, web and model tests and the fast TLA+ configurations
on every push ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), and
publishes the binaries and the site only when all of them pass.

## Prior art and neighbours

None of the pieces is new on its own. What this project tries is the
combination, enforced, with receipts, and measured in the open.

- **[weave](https://github.com/Ataraxy-Labs/weave)** is the closest neighbour.
  It merges by entity (C and Python among its languages), has a landing
  gate (`weave land` with a verify command) and an experimental entity
  claim layer on an Automerge document. Its claims are advisory and do not
  expire; dibs claims are enforced at the gate and expire after 120 seconds
  without a request from the holder. On the git.git
  replay weave resolves more real conflicts than dibs (12.4% against 6.8%).
- **[Mergiraf](https://codeberg.org/mergiraf/mergiraf)** is a syntax-aware
  merge driver, and the strongest merge engine in our replay: it resolves 31.6%
  of the files Git could not merge. It is a merge tool, not a coordinator,
  and it is GPL-3.0, so dibs runs it only as a separate program in the
  replay.
- **Cursor** wrote that it [built a new version control system for its agent
  swarm](https://cursor.com/blog/agent-swarm-model-economics) (July 2026),
  with collisions resolved after the fact by a neutral merge agent. Earlier,
  it [tried locks](https://cursor.com/blog/scaling-agents) and wrote that
  "Twenty agents would slow down to the effective throughput of two or
  three, with most time spent waiting". Those were task-level locks the model managed by hand. Dibs claims
  are per function, taken on the edit path, and expire; whether that avoids
  the same fate is exactly what the live experiment measures. As far as I
  can find, Cursor's swarm VCS is not released.
- **Anthropic's Scion** ([Redesigning source control at
  Anthropic](https://www.anthropic.com/engineering/redesigning-source-control),
  October 2026) is a server-authoritative version control system for one
  very large monorepo, built for throughput and checkout speed. It is
  storage, not coordination, and Anthropic chose post-merge testing over a
  merge queue lock. Anthropic says it is "by no means a suitable replacement
  for git for general use". Dibs sits on top of plain Git.
- Merge queues (bors and its successors) have gated landings for years. The
  gate here is the same idea, with claims and freshness checked first.

## License

MIT. See [LICENSE](LICENSE).

If dibs is useful to you, you can [buy me a coffee](https://buymeacoffee.com/winnerkarthik).

`ai-agents` `coding-agents` `multi-agent` `collaboration-protocol` `git` `merge` `tree-sitter` `rust` `go` `typescript` `tla-plus` `mcp`
