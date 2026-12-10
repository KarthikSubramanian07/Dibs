# Honesty

What is measured, what is derived, what is only a plan, every weakness I
know of, and what would change my mind. If you find a weakness that is not
on this page, it belongs here; please open an issue.

## Measured, derived, vision

| Claim | Status | Evidence |
| --- | --- | --- |
| Agents see who holds which function, and a denied agent is told where it can work instead. | **Built and tested.** | `simon` claims and coupling packages and their tests; [`docs/two-agents.sh`](two-agents.sh); the live demo. |
| Nothing reaches the trunk without passing the gate. | **Built, tested, model checked within bounds.** | `simon/gate` tests; the `Green` property in [`spec/tla/`](../spec/tla/README.md); `simon check-trace` on recorded runs. |
| Every landing carries a signed, hash-chained receipt that anyone can verify. | **Built and tested.** | Go signs, Rust verifies, both pass the shared vectors in [`spec/vectors/`](../spec/vectors/README.md); the browser verifies with the same Rust code as WebAssembly. |
| Function grain cuts collisions compared with file grain. | **Measured**, on human history, by about a quarter on git.git. | [RESULTS.md section 3](RESULTS.md#3-how-often-concurrent-work-collides). |
| Claims plus the gate cut the wasted spend of a team of agents. | **Not shown. In progress.** | The live experiment; the prediction was recorded before it ran ([`prereg.json`](../results/model/prereg.json)). |
| Claims make a team of agents faster on the published Git task. | **The model predicts they do not, by much.** | [`prediction.json`](../results/model/prediction.json): 1.29x to 1.30x at 32 agents. |
| A scaling law for agent teams. | **Derived**, and it does not beat a naive baseline on held-out points. | [RESULTS.md section 5](RESULTS.md#5-the-model). |
| An official OptimizationBench score. | **None.** The judge refused the free runner. | [RESULTS.md section 7](RESULTS.md#7-the-benchmark-judge). |
| Landing disjoint changes in parallel; read leases on the signatures a change depends on; dibs for many repositories and many coordinators. | **Vision.** Not built. | |

## Known weaknesses

**The core question is open.** Nothing in this repository shows that a
team of agents finishes more, wastes less or goes faster with dibs. The
live experiment that would show it is running, at 4 and 8 agents, one seed
per cell. One seed is one sample: differences between arms need repeats
before they mean much.

**Function grain is not a large lever on real history.** On git.git, two
neighbouring topics share a function 6.7% of the time against 9.2% for a
file. At 8 in flight, 55% against 68%. Work clusters on the same hot code,
and a finer lock does not make a hot spot cooler.

**The merge engine is the weakest of the three structured ones on real
conflicts.** On the 3,211 git.git files Git could not merge, dibs merged
6.8%, weave 12.4%, Mergiraf 31.6%. dibs only merges edits to different
entities; most real conflicts are two edits to one function. The design
bet is that claims stop those edits from happening, so the merge does not
need to be clever. That bet is untested on agents.

**Claims do not catch behaviour.** Two agents can change two different
functions that break each other, for example a new parameter on one side
and a new caller with the old signature on the other. The claims allow it,
the entity merge merges it, and only the gate's check can catch it, if the
check covers it. Granted claims carry a heads-up about coupled functions
held by others; that is a warning, not a lock.

**The gate is serial.** One landing at a time, each running the project's
check. In the lab the quick check takes about 35 seconds, so at 8 agents a
landing can wait minutes. Cursor reported that a strict correctness gate
serialized its system; this gate has the same shape and has not yet been
shown to avoid that.

**Claims need cooperation, and the gate is the backstop.** The Claude Code
pre-edit hook blocks an edit to an entity the agent does not hold, and a
post-command hook checks what shell commands changed (and, with
`--auto-claim`, calls dibs on it when it is free). An agent that writes
files some other way can edit without dibs. The gate still refuses to land
anything unclaimed (`NoHook` in the TLA+ model checks exactly this), but by
then the tokens are spent.

**Leases can be held for a long time.** A lease lasts 120 seconds and any
request from the holder renews it. A live agent that keeps working on one
function keeps it. The queue is first in, first out, and a denial suggests
other work, but nothing forces a holder to let go.

**Six languages.** Entities come from tree-sitter grammars for C, Python,
Rust, Go, JavaScript and TypeScript. Every other file is one whole-file
entity, so claims there are file locks.

**The replay measures humans, not agents.** Topics merged next to each
other on a mainline stand in for agents working at once. Human topics on
git.git average 12 files and 37 entities; an agent's change may be smaller
or larger. Half of the files both sides changed on git.git sit in merges
with several merge bases and were skipped. Git's verdict is what today's
Git does, not what the maintainer saw. A clean merge that differs from the
maintainer's file may be wrong or may be a valid alternative, and the
numbers cannot tell which. The fleet replays seeded samples, not every
merge.

**The model is fitted to thin data.** Four team sizes, one run each, a
median artifact speedup rather than a rate of work. The coherence term is
identified for 2 of 24 curves. The best fitted law does not beat "32
agents do what 16 did". Agent capacity comes from a closed form that
treats pairs as independent and is a lower bound; it also assumes agents'
footprints look like the history's changes.

**The TLA+ model is small and is not the code.** It checks the protocol at
3 agents, 3 entities and up to 2 landings, or a slightly larger world with
1 landing. The Go code is tested separately, and `simon check-trace`
replays recorded logs against the same four properties.

**No benchmark score.** The official judge needs eight dedicated Intel
CPUs. The free runner has four, and the judge stops. A run in an 8-vCPU
virtual machine on four host CPUs is possible but its timings would mean
nothing on the benchmark's scale.

**Receipts prove what was signed, not that it was right.** A receipt shows
that `simon` saw this change pass this check at this time, and that the
ledger was not edited afterwards. It does not show the check was any good.
The cost fields are reported by the agent harness from the model's own
usage counters; `simon` signs them but cannot check them.

**One coordinator, one machine, a handful of agents.** `simon` is one
process. Claims live in memory and do not survive a restart (safe: agents
ask again). Nothing has been run near the hundreds of agents that Cursor
and Anthropic describe.

**The public demo is a demo.** The bots are scripts, labeled in every
event. The house writes the visitor's change itself, a counter line in the
function or a counter comment on the variable, and the gate's check only
asks that the result still parses.

## What would change my mind

- **Claims do not cut waste.** If, over repeated seeds at 8 agents, the
  arms with claims do not have a lower share of wasted spend than plain
  Git, the coordination layer is not worth its friction.
- **Leases turn into locks.** If blocked time grows with team size the way
  Cursor described for its locks (twenty agents at the throughput of two
  or three), then per-function leases have not fixed the problem, only
  shrunk it.
- **The gate is the bottleneck.** If queue wait dominates wall time at 8
  agents, a serial gate is the wrong design and parallel landing for
  disjoint footprints has to come first.
- **Agents do not stay inside functions.** If real agent footprints span
  many functions per change, function grain buys little over file grain.
- **A good merge is enough.** If Mergiraf plus a post-merge check gets the
  same results as claims plus the gate, with no claims, then the claims
  are overhead.
- **The law is wrong.** If a function-level run of the Git task lands
  above the generous band in [`prediction.json`](../results/model/prediction.json),
  the model puts the Git ceiling in the wrong term.
