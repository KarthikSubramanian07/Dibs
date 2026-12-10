# The protocol, model checked

`docs/PROTOCOL.md` makes four promises about claims and landing: Exclusive,
Claimed, Green and Live. They are promises about interleavings. Three agents,
a coordinator and a lease timer can take their steps in more orders than
anyone can review by hand, and the bugs live in the orders nobody thought of.

This directory holds a small formal model of sections 4 and 5 of the protocol
and the configurations that check it. A model checker (TLC) tries every order
of steps the model allows, within stated bounds, and either reports that the
promises held in all of them or prints the exact sequence of steps that
breaks one.

You do not need to know TLA+ to read this page. You need it only to read
`Dibs.tla`, and that file is commented step by step.

## Run it

```
./run.sh              # every configuration
./run.sh Dibs Live    # only the named ones
./run.sh --list       # what exists and what each must show
```

Needs Java 11 or newer and `curl`. The recorded run used Java 25. The script
downloads the TLA+ tools (release v1.8.0, checksum pinned) into `.tools/` on
first use. Nothing it downloads or writes is committed.

It uses 4 worker threads and a 1200 MB Java heap. Set `TLC_WORKERS` and
`TLC_HEAP_MB` to change that.

The script exits 0 only if every correct model passes and every broken model
fails in exactly the way it is meant to. A broken model that passes is a
failure, because it would mean the property it targets checks nothing.

Full TLC logs go to `.out/`. `python3 summarize.py` reads them and writes
`results/tla/summary.json`: for each configuration the TLC version, states
generated, distinct states, depth, wall time, the outcome, and for a broken
one the violated property and the length of the counterexample.

## The recorded run

Every configuration showed what it must. Run on 2026-12-10 with
`TLC_WORKERS=3 TLC_HEAP_MB=2048 ./run.sh`, TLA+ tools release v1.8.0 (TLC
reports itself as version 2026.12.06.053005, rev ee917f6), Java 25.0.2, on a
shared 8-core machine. In that run the `NoHook` process ended after seven
minutes without printing any verdict, so `NoHook` was run again alone with
the same settings; its row is from that second run. The machine's load
average was between 20 and 38 throughout, so the wall times describe that
machine on that night more than they describe TLC. The source of every
number below is `results/tla/summary.json`.

| Configuration | Must show | Showed | States generated | Distinct states | Depth | Seconds | Trace states |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| `Dibs` | no error | no error | 8,517,825 | 955,818 | 42 | 442 | |
| `NoHook` | no error | no error | 10,426,535 | 955,818 | 34 | 387 | |
| `Dibs_4x3` | no error | no error | 751,924 | 77,848 | 37 | 85 | |
| `Dibs_3x4` | no error | no error | 1,122,947 | 108,338 | 36 | 112 | |
| `Live` | no error | no error | 3,638,953 | 456,840 | 29 | 494 | |
| `Witness_Handover` | `NeverHandedOver` violated | `NeverHandedOver` violated | 441,403 | 74,706 | 18 | 51 | 18 |
| `Broken_DoubleGrant` | `Exclusive` violated | `Exclusive` violated | 47 | 6 | 3 | 1 | 3 |
| `Broken_SkipClaims` | `Claimed` violated | `Claimed` violated | 13,188 | 2,698 | 10 | 3 | 10 |
| `Broken_SkipFreshness` | `NoLostUpdate` violated | `NoLostUpdate` violated | 262,301 | 45,572 | 17 | 21 | 17 |
| `Broken_SkipCheck` | `Green` violated | `Green` violated | 6,312 | 1,285 | 9 | 3 | 9 |
| `Broken_UnpinnedLease` | `Claimed` violated | `Claimed` violated | 16,543 | 2,705 | 10 | 7 | 10 |
| `Broken_SloppySync` | `NoLostUpdate` violated | `NoLostUpdate` violated | 492,858 | 86,894 | 18 | 63 | 18 |
| `Live_NoFairness` | `Live` violated | `Live` violated | 11,477 | 3,048 | 6 | 4 | 6 |
| `Live_StalledPass` | `Live` violated | `Live` violated | 439,835 | 81,434 | 11 | 66 | 10 |

"Trace states" counts the states TLC printed in the counterexample,
including the initial state; for the two liveness failures the last of them
is the state the run then stutters in forever. The broken models are
searched breadth first with one worker, so each invariant trace is a
shortest one. The correct models explore their whole state space; for them
"depth" is the longest shortest path TLC found, and for a broken model it is
how deep the search had reached when it stopped.

## The model in plain words

### The world

There is a set of **agents** and a set of **entities**. An entity stands for
a function, a type, or any other unit that can be claimed. The **trunk** gives
each entity a version number, starting at 0. Every landing that changes an
entity gives it the next number. The model does not look at code. A version
number stands for "this exact text", and that is enough to ask who replaced
which text.

### What is remembered

| Name | Who owns it | Meaning |
| --- | --- | --- |
| `trunk` | coordinator | The current version of every entity. |
| `claims` | coordinator | For each agent, the entities it holds dibs on. |
| `gate` | coordinator | The landing being processed and the step it is at, or idle. |
| `base` | agent | For each entity, the version the agent's worktree started from. Set by sync. |
| `work` | agent | The agent's edits that have not landed. Each edit remembers the version it was written against. |
| `alive` | nobody | Whether the agent has crashed. The coordinator cannot see this. |
| `ledger` | the model only | One receipt per landing. Not part of the system. It records history so the promises can be checked. |

### The steps

At each moment the model picks any one step that is allowed and takes it.
Nothing is ever forced to happen, so "an agent is slow" and "an agent is
dead" need no special treatment in the safety checks.

| Step | What happens | Allowed when |
| --- | --- | --- |
| Claim | An agent calls dibs on a set of entities. All or nothing. | No other agent holds any of them. |
| Release | An agent gives one entity back. | It holds it. |
| Expire | The coordinator drops a claim because the lease ran out. | Any time, except while the holder's landing is inside the gate. |
| Sync | An agent brings its worktree up to the trunk. Edits written against text the trunk has since replaced are dropped and must be redone. | Its worktree is behind. |
| Edit | An agent edits an entity in its worktree. | With the edit hook: it holds the entity. Without: always. |
| Crash | An agent stops for good. Its claims stay behind. | Any time. |
| Submit | An agent asks to land its edits. | It has edits and the gate is idle. |
| Pass, step 1 | Claims. Reject unless the agent holds every entity it changed. | |
| Pass, step 2 | Freshness. Reject unless, for every entity it changed, the agent started from the version on the trunk now. | |
| Pass, step 3 | Merge. | |
| Pass, step 4 | Check. May pass or fail. The model does not know which, so it tries both. A failure rejects. | |
| Pass, step 5 | Advance. The trunk takes the change, a receipt is written, the claims are released or kept. | |

There is no Deny step. A denied claim changes nothing, so the model only
needs to say when a claim is granted.

The five pass steps are separate steps on purpose. Between any two of them
other agents can claim, release, edit and crash, and leases can run out. A
model that treated a landing as one instant would hide exactly the bugs that
come from a check taking minutes.

### What is checked

Each promise becomes an **invariant**: a statement that must be true in every
state the model can reach.

| Invariant | In words | Protocol |
| --- | --- | --- |
| `Exclusive` | No two agents hold the same entity. | Exclusive |
| `Claimed` | Every receipt shows the agent held every entity it changed, at the moment the trunk advanced. | Claimed |
| `NoLostUpdate` | Every receipt shows the version that was replaced is the version the edit was written against. | follows from freshness |
| `Green` | Every receipt shows a passed check. | Green |
| `LedgerComplete` | Every version step on the trunk has a receipt. Nothing gets onto the trunk around the gate. | |
| `MergeClean` | From step 3 on, no entity was changed by both the landing and the trunk. | "this merge has no conflict at the entity level" |
| `Covered` | From step 2 on, the landing's agent holds everything it changed. | the reason `Claimed` holds |
| `EditsOnBase` | Every pending edit was written against the agent's base. | the reason step 2 can compare bases |
| `BaseBehind` | A worktree is never ahead of the trunk. | sanity |
| `TypeOK` | Every variable has the shape it should. | sanity |

A **lost update** is the failure `NoLostUpdate` rules out: agent A lands a
change to a function, and agent B, who never saw A's version, lands its own
edit on top and A's change is gone. No conflict is reported because B's
change is a clean edit of the old text.

### Live, and what it assumes

`Live` says: if an agent has crashed while holding a claim, that claim is
eventually gone. A dead agent cannot block the team.

Nothing can be shown to happen "eventually" in a model where no step is ever
forced. `Live` holds under two assumptions, both about the coordinator and
none about agents:

1. **ExpiryFair.** For each agent `a` and entity `e`: if the step "the lease
   of crashed agent `a` on `e` runs out" stays possible forever, it
   eventually happens. In TLA+ this is weak fairness on `Expire(a, e)`
   restricted to crashed holders, `WF_vars(~alive[a] /\ Expire(a, e))`. It
   says the lease timer of a holder that stopped renewing does fire. It
   assumes nothing about the leases of live agents.
2. **PassFair.** If the gate has a next step and that stays true forever, it
   eventually takes one. This is weak fairness on the gate, `WF_vars(PassStep)`.
   It says the gate finishes every landing it starts. In the real system this
   rests on the time limit of the check.

The second assumption is not decoration. Claims are pinned while their
holder's landing is inside the gate, so a pass that hangs would hold a dead
agent's claims forever. The configuration `Live_StalledPass` drops the
assumption and TLC shows exactly that run.

An agent that goes quiet without crashing is covered by the same `Expire`
step in the safety checks. `Live` is stated for crashed agents because that
is the case where assuming the timer fires is beyond dispute.

## The configurations

All configurations use the same `Dibs.tla`. They differ in the constants.

"Up to N landings" is a bound on the run: once the trunk has advanced N
times, agents start no new work. Claims still drain and agents can still
crash. The safety runs treat agents as interchangeable and entities as
interchangeable (symmetry reduction), so two states that differ only by
renaming count as one. The liveness runs do not, because that shortcut is
not sound for liveness.

**Correct models.** TLC must report no error.

| Configuration | What it is |
| --- | --- |
| `Dibs` | The protocol as written, edit hook enforced. 3 agents, 3 entities, up to 2 landings. |
| `NoHook` | The same with no edit hook: any agent may edit any entity without holding it. This is a missing hook, or an agent that writes files some other way. The gate alone has to protect the trunk. |
| `Dibs_4x3`, `Dibs_3x4` | Larger worlds, up to 1 landing. |
| `Live` | The liveness property under the two fairness assumptions. 3 agents, 3 entities, up to 1 landing. |

**Witness.** A correct model checked against a statement that is false on
purpose, so that TLC prints a healthy run.

| Configuration | What it shows |
| --- | --- |
| `Witness_Handover` | One agent lands an entity. A second agent claims it, syncs, edits it and lands it too. The invariants are not true merely because the model cannot get work onto the trunk. |

**Broken models.** Each removes one safeguard. TLC must find the damage.

| Configuration | The bug | What breaks |
| --- | --- | --- |
| `Broken_DoubleGrant` | A claim is granted without looking at other holders. | `Exclusive` |
| `Broken_SkipClaims` | The gate skips step 1. | `Claimed` |
| `Broken_SkipFreshness` | The gate skips step 2. | `NoLostUpdate`: a landing overwrites a version it never saw. |
| `Broken_SkipCheck` | The gate advances the trunk even if the check failed. | `Green` |
| `Broken_UnpinnedLease` | A lease may run out while its holder's landing is inside the gate. | `Claimed` |
| `Broken_SloppySync` | Sync moves the base forward but keeps edits written against the old text. | `NoLostUpdate`, and the gate cannot see it. |
| `Live_NoFairness` | No fairness at all: the lease timer may never fire. | `Live` |
| `Live_StalledPass` | Leases expire fairly but the gate may hang. | `Live` |

## What the model taught us

These came out of writing and checking the model. They are the reason to
have one.

1. **Leases must be pinned while a landing is inside the gate.** The
   protocol checks claims in step 1 and advances in step 5, and the check in
   between can run for a long time. If the lease runs out in that window, the
   landing changes an entity its agent no longer holds, and another agent
   may already have claimed it. `Broken_UnpinnedLease` is the trace: ten
   states, nine steps. The model's fix is that `Expire` does not touch the
   claims of the agent whose landing is in the gate. The same must hold for release
   requests from that agent. An implementation can also get there by
   checking claims again in the same critical section as the advance; that
   alternative is not model checked here.
2. **Liveness depends on the check having a time limit.** This is the price
   of the pin. See `Live_StalledPass`.
3. **Freshness trusts sync.** Step 2 compares the base of the submitted
   commit with the trunk. If `dibs sync` moves the base forward while
   keeping an edit that was written against the old text (for example by
   resolving a conflict in favor of the local side), the gate sees a fresh
   base and lets a lost update through. `Broken_SloppySync` is the trace.
   Sync has to drop such edits or stop and make the agent redo them.
4. **The edit hook is a courtesy, not a safeguard.** With the hook, an agent
   can still end up with an edit to an entity it does not hold: it claims,
   edits, and the lease runs out. So the gate must handle unheld edits
   whether or not the hook is installed, and the model shows it does. In
   the recorded run `Dibs` and `NoHook` reach the same number of distinct
   states (955,818), which is consistent with this argument. What the hook buys is
   earlier feedback: the agent is stopped before it spends effort on an edit
   the gate would reject.

## What the model does not cover

Passing these checks does not show the following. Each needs its own tests.

- **The merge algorithm.** The model treats an entity as indivisible. The
  merged tree takes the landing's version of every entity it changed and the
  trunk's version of the rest. Whether the entity merge of PROTOCOL section 6
  really produces that tree from real source files is not modelled.
- **The footprint.** The model assumes the gate knows exactly which entities
  a commit changed. If the footprint misses an entity, steps 1 and 2 check
  the wrong set.
- **The check being sound.** `Green` says the trunk only moves after the
  check said yes on the merged tree. It does not say a passing check means
  the code is right, or that the check gives the same answer twice.
- **Clocks and clock skew.** The model has no time. A lease can run out at
  any moment, so safety does not depend on lease length or on any clock
  being right. But an implementation that replaces the pin with a timing
  argument ("the lease is renewed at submit and outlasts the check") is
  relying on clocks, and that argument is outside the model.
- **File level claims, wait queues, heads-up lists, suggestions.** Entities
  here are flat. A claim on `#file:*` and the first in, first out queue of
  `wait: true` are not modelled.
- **Coordinator crashes.** The coordinator is a single process whose steps
  are atomic and whose claims table is never lost. Restarts, lost requests
  and duplicated requests are not modelled.
- **Dishonest agents.** An agent that forges its commit history can defeat
  freshness. `Broken_SloppySync` shows the honest mistake version of this.
- **Receipts.** The ledger here is a bookkeeping device. Hashing, chaining
  and signing are tested against `spec/vectors/`.
- **Starvation.** `Live` is about claims of dead agents. Nothing here shows
  that every live agent eventually gets its claim or its landing.
- **All sizes.** TLC checks the finite worlds listed above, exhaustively.
  It is not a proof for every number of agents, entities and landings.

## How to read a trace

When TLC finds a violation it prints the run that leads to it, one state per
step. The logs use a compact form that shows only what changed:

```
State 4: <Submit(a1) line 234, col 5 to line 239, col 61 of module Dibs>
/\ pass = [agent |-> a1, phase |-> "claims", green |-> FALSE]
```

Read this as: the fourth state was reached by the step `Submit` taken by
agent `a1`, and the only thing that changed is that the gate now holds
`a1`'s landing at the claims step.

A few notations:

- `(e1 :> 0 @@ e2 :> 1)` is a table: `e1` maps to 0 and `e2` maps to 1.
- `<<>>` in `work` means the agent has no pending edits.
- A receipt `[agent |-> a2, seen |-> (e1 :> 0), replaced |-> (e1 :> 1), held |-> {e1}, green |-> TRUE]`
  reads: `a2` landed a change to `e1`. The edit was written against version
  0. It replaced version 1. `a2` held `e1` at that moment and the check had
  passed. Seen 0 but replaced 1 is a lost update.

## Files

| File | What |
| --- | --- |
| `Dibs.tla` | The model. |
| `models/*.cfg` | One TLC configuration per run. |
| `run.sh` | Fetches the tools, runs every configuration, compares outcomes with expectations. |
| `summarize.py` | Reads the TLC logs in `.out/` and writes `results/tla/summary.json`. |
