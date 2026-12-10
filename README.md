# dibs

**Version control for teams of AI agents.**

More agents on one codebase do not reliably buy more progress. Replit
measured it on a Git optimization task: with Claude Opus 5.5, one agent made
the code 1.269x faster for $5.25, and 32 agents made it 1.287x faster for
$202.75
([Replit Frontier, "Throwing Headcount at the Problem", 2026-11-19](https://frontier.replit.com/throwing-headcount-at-the-problem/);
the points are in [`model/data/frontier_headcount.csv`](model/data/frontier_headcount.csv)
and re-checked against the article's chart data by the model script). Thirty
one extra agents bought two hundredths of a speedup. The model in this
repository says most of that flatness is a task with little left to divide.
The rest is agents getting in each other's way: they work in parallel,
blind, and find out about each other at merge time, after the tokens are
spent. That part is what this project is about.

Git has no concept of dibs. This project adds one. Before an agent edits a
function, it calls dibs on it, and everyone can see who holds what. If
someone already has it, the agent is told who, why, and which functions
nearby are free. Nothing reaches the trunk until it passes the gate, which
merges the change onto the current trunk and runs the project's check on
the result. Every landing carries a signed, hash-chained receipt that anyone
can verify, in the terminal or in the browser.

What is here: a working coordinator, a CLI, an entity-level merge, a receipt
format with two independent implementations, a TLA+ model of the protocol,
a replay of 256,616 real merges from 19 public repositories, a scaling
model fitted to Replit's 96 published points, and a live demo. What is not
here yet: proof that any of it makes a team of agents faster. That
experiment is running. The results table below says which numbers are
measured, which are derived, and which are still in progress, and some of
them do not flatter this project.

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

Every number links to the file it comes from. **Measured** means this
repository ran it. **Derived** means arithmetic or a fit on measured or
published numbers. **Published** means someone else measured it. Full
definitions are in [docs/RESULTS.md](docs/RESULTS.md); weaknesses are in
[docs/HONESTY.md](docs/HONESTY.md).

| Finding | Number | Kind | Source | Reproduce |
| --- | --- | --- | --- | --- |
| Git task, Claude Opus 5.5, 1 agent and 32 agents | 1.269x for $5.25; 1.287x for $202.75 | Published | [frontier_headcount.csv](model/data/frontier_headcount.csv) | [RESULTS.md, section 1](docs/RESULTS.md#1-the-published-baseline) |
| Two topics merged next to each other in git.git share a file / a function | 9.2% / 6.7% (15,885 topics) | Measured | [git.json](results/replay/git.json) | [replay](results/replay/README.md#reproduce) |
| Same, with 8 topics in flight | 67.8% / 55.1% | Measured | [git.json](results/replay/git.json) | [replay](results/replay/README.md#reproduce) |
| Same across 19 repositories, median pair, file / function | 10.9% / 9.0% | Measured | [fleet README](results/replay/fleet/README.md) | [fleet](experiments/replay/fleet/README.md#reproducing-a-number) |
| **Files Git could not merge (git.git, 3,211): merged cleanly by Mergiraf / weave / dibs** | **31.6% / 12.4% / 6.8%** | Measured | [git.json](results/replay/git.json) | [replay](results/replay/README.md#reproduce) |
| Why dibs loses there: conflicted files where both sides changed the same function | 89.8% (1,492 of 1,662) | Measured | [git.json](results/replay/git.json) | [replay](results/replay/README.md#reproduce) |
| Conflicted files where the sides changed different functions, merged by dibs | 146 of 170 | Measured | [git.json](results/replay/git.json) | [replay](results/replay/README.md#reproduce) |
| Files Git merged cleanly that dibs turned into a conflict (of 31,362) | 7 | Measured | [git.json](results/replay/git.json) | [replay](results/replay/README.md#reproduce) |
| Agents git.git holds before a shared unit is more likely than not, file / function | 4 / 4 to 5 (a lower bound) | Derived | [capacity.json](results/model/capacity.json) | `cd model && uv run python -m dibs_model.capacity` |
| **Best predictor of the 32-agent point: a naive "32 agents do what 16 did"** | RMSE (log) 0.133, against 0.136 for the best fitted law | Derived | [summary.json](results/model/summary.json) | `cd model && uv run python -m dibs_model.report` |
| Git task, Opus, 32 agents: ownership by file against by function | 1.29x against 1.30x | Model prediction | [prediction.json](results/model/prediction.json) | `cd model && uv run python -m dibs_model.report` |
| Protocol: 14 TLC configurations (5 correct, 1 witness, 8 deliberately broken) | all 14 showed what they must | Measured (bounded) | [tla/summary.json](results/tla/summary.json) | [spec/tla](spec/tla/README.md#run-it) |
| **Official benchmark judge on a free 4-CPU runner** | refused: "requires at least eight available logical CPUs". Nothing here is claimable. | Measured | [48496115771.json](results/bench/48496115771.json) | [bench](experiments/bench/README.md#what-the-pipeline-does) |
| Live agents, plain Git against dibs, 4 arms at 4 and 8 agents | **in progress**; the prediction was recorded first | Pre-registered | [prereg.json](results/model/prereg.json) | [collide](experiments/collide/harness/README.md#run-it) |
| Replay fleet: 66 more repositories counted, not yet replayed | **in progress** | | [fleet README](results/replay/fleet/README.md) | [fleet](experiments/replay/fleet/README.md#running-it) |

Read plainly: calling dibs at function grain cuts collisions by about a
quarter on git.git, not by an order of magnitude. As a merge engine, dibs
resolves the fewest real conflicts of the three structured engines,
because most real conflicts are two edits to one function, which is the
case dibs is built to prevent rather than merge. And four published team sizes with one run each cannot tell the
scaling laws apart. If the live experiment shows that claims and the gate
do not cut wasted spend, this README will say so.

## What this is not

- **Not a Git replacement.** Storage, history and interchange stay plain
  Git. `simon` moves one branch with `git update-ref`.
- **Not a speedup, yet.** Nothing here shows a team of agents going faster
  with dibs. The model even predicts that on the Git task it will not, by
  much: that task has little work to divide.
- **Not a better merge tool than Mergiraf.** See the table.
- **Not checked for behaviour.** Disjoint functions can still break each
  other (change a signature on one side, add a caller on the other). The
  claims do not catch that; only the gate's check can, and only if the
  check covers it.
- **Not parallel at the gate.** Landings go through one at a time, each
  running the check. With a slow check, the queue is the bottleneck.
- **Not tested at scale.** The largest run is a handful of agents on one
  machine. The TLA+ model is checked at small bounds: 3 agents, 3
  entities and up to 2 landings, or a slightly larger world with 1 landing.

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
on every push ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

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

`ai-agents` `coding-agents` `version-control` `git` `multi-agent` `merge` `tree-sitter` `rust` `go` `typescript` `tla-plus` `mcp`
