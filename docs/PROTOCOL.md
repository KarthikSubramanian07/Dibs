# The Dibs protocol

Version 0.1. This document is the contract between every component in this
repository. If code and this document disagree, one of them has a bug.

Git was designed for people who talk to each other. Agents do not talk. They
work in parallel, blind, and find out about each other at merge time, after
the tokens are spent. Dibs moves that discovery to the start of the work.

Three guarantees:

1. **Agents see each other live, down to the function.** Before editing, an
   agent calls dibs on the functions it will change. Everyone can see who
   holds what.
2. **Nothing lands until it passes a check.** Work reaches the trunk only
   through a gate that merges it onto the current trunk and runs the
   project's check on the merged result.
3. **Every change carries a receipt.** Each landing produces a signed,
   hash-chained record of what changed, which check passed, and what it cost.

## 1. Vocabulary

| Term | Meaning |
| --- | --- |
| entity | A named unit of code: a function, type, macro, global, class or method. The unit of ownership. |
| dibs (claim) | An exclusive, expiring right to change one entity. |
| footprint | The set of entities a change touches. |
| trunk | The single branch that is always green. |
| land | To put a change on the trunk through the gate. |
| the gate | The only way onto the trunk. It merges a change onto the current trunk and runs the check on the result. |
| receipt | The signed record of one landing. |
| the map | The live view of entities and who holds them. |
| `simon` | The coordinator daemon. As in Simon says: nothing lands unless Simon says. |
| `dibs` | The command line tool and the core library. |

## 2. Entities

An entity id is a string:

```
<repo-relative path>#<kind>:<name>
```

Examples: `xdiff/xdiffi.c#fn:xdl_recs_cmp`, `xdiff/xdiff.h#type:xpparam_t`,
`xdiff/xmacros.h#macro:XDL_MIN`.

Kinds: `fn`, `type`, `macro`, `var`, `class`, `method`, `decl`, `file`.

Rules:

- Ids are derived from the syntax tree (tree-sitter), not from line numbers,
  so they survive edits elsewhere in the file.
- If two entities in one file would get the same id (for example the same
  function under two `#ifdef` branches), the second and later ones get a
  suffix `~2`, `~3` in source order.
- `method` names are qualified by their container: `#method:Parser.parse`.
- An id is split at the first `#` that is followed by a kind and a `:`. A path
  may contain `#`, and so does the name of a private JavaScript method:
  `p.js#method:A.#run`.
- Every file also has a whole-file entity `<path>#file:*`. It is the fallback
  for languages without a grammar and for text outside any named entity
  (includes, file-level comments). A claim on `#file:*` covers every entity
  in the file.
- A new entity that does not exist on the trunk yet can be claimed by the id
  it will have.

Each entity record:

```json
{
  "id": "xdiff/xdiffi.c#fn:xdl_recs_cmp",
  "path": "xdiff/xdiffi.c",
  "kind": "fn",
  "name": "xdl_recs_cmp",
  "start_line": 257, "end_line": 344,
  "start_byte": 7421, "end_byte": 9903,
  "sig_hash": "b3:9f2c...",
  "body_hash": "b3:1a77...",
  "refs": ["xdl_split", "XDL_MIN"]
}
```

`sig_hash` covers the declaration (name, parameters, return type). `body_hash`
covers the whole entity text. `refs` are identifiers used inside the entity
that name other entities in the index. They form the coupling graph: an edge
from `A` to `B` means `A` uses `B`.

Hashes are BLAKE3, hex, prefixed `b3:`.

## 3. Footprints

The footprint of a change from tree `base` to tree `head` is a list of

```json
{ "id": "<entity id>", "change": "body" | "sig" | "add" | "del" }
```

- `body`: the entity text changed but its signature did not.
- `sig`: the signature changed.
- `add` / `del`: the entity exists on only one side.
- A change outside every named entity is reported on `<path>#file:*`.
- So are a new file mode (`chmod +x`) and a submodule that moves to another
  commit, which change what lands but no text.
- A file in a language with no grammar is reported as one `#file:*` entry.

## 4. Claims

A claim is `(agent, entity, intent, lease)`.

- At most one agent holds dibs on an entity at a time. A claim on `#file:*`
  conflicts with every claim inside that file, and the reverse.
- Claims expire. The default lease is 120 seconds, renewed by any request
  from the holding agent. A dead agent cannot block the team.
- A claim request names one or more entities and is all or nothing.
- If the request is denied, the response says who holds each contested
  entity, their stated intent, when the lease runs out, and up to five
  unclaimed entities nearby, best first: functions and methods before
  types, macros and variables; then the same file as a contested entity,
  then the same directory, then the rest; within each of those, nearest in
  the coupling graph first. The agent is told where it can work instead,
  and the command line prints the two commands to run next: claim the
  first free entity, or wait in line for the contested ones.
- A request may set `wait: true` to join a first-in, first-out queue for the
  contested entities. With `wait_ms` simon holds the request open up to
  that long (at most half a lease) and answers 200 if the claim comes
  through: when the holder lands, releases, or its lease runs out.
  If the agent gives the request up in the meantime (it releases the
  entities, asks for others or leaves), the answer is 409
  `request_withdrawn` and the agent is not put back in line.
- simon does not detect a deadlock. Two agents that each hold what the other
  waits for both stay in line, and because asking again renews a lease,
  neither claim runs out while they keep asking. To avoid it, ask for
  everything a change needs in one request, which is all or nothing. To get
  out of it, one of them stops waiting and releases what it holds.
- When a claim is granted, the response carries a heads-up list: other
  agents who hold dibs on entities coupled to the granted ones. Those agents
  get a `claim.headsup` event too.
- When a claim is granted, the response carries the trunk commit and each
  entity's current `body_hash`. The agent must be working from that version.
  Before answering, simon reads the trunk branch, and if it moved without
  the gate (a push, a plain merge) it rebuilds its index from the new tip
  and records `trunk.moved`. A grant therefore always names the trunk as
  it is.
- **A grant is tied to the trunk.** An entity is *behind* in a worktree when
  its text at the merge base of the worktree's `HEAD` and the granted trunk
  differs from its text on that trunk: another agent landed a change to it
  after the worktree last met the trunk. Editing it then edits an old copy,
  which later conflicts or is rejected as `stale`. So:
  - `dibs call` brings the worktree up to the granted trunk (`dibs sync`,
    with the entity merge, keeping uncommitted work) when a granted entity
    is behind, and says so. `--no-sync` only reports it.
  - The edit hook denies an edit to an entity that is behind, even when the
    agent holds it, and says to run `dibs sync` and redo the edit on the
    new text. The post-command hook says the same about a shell change made
    on an old copy.
  - `dibs land` brings the worktree up to the trunk it just made, so the
    next change starts current.
  The gate's freshness rule (section 5, step 2) stays: it is the check
  that catches what got past the hooks.

## 5. Landing

An agent works in its own Git worktree on its own branch and asks to land a
commit. `simon` processes one landing at a time, in order:

1. **Claims.** Compute the footprint from the merge base of the commit and
   the trunk. Every footprint entity must be covered by a claim the agent
   holds. Otherwise reject with `unclaimed` and list the entities and their
   holders.
2. **Freshness.** For every footprint entity, the version at the agent's
   merge base must equal the version on the trunk now. Otherwise reject with
   `stale`. The agent runs `dibs sync` and redoes the edit on the new text.
3. **Merge.** Merge the commit onto the trunk in a scratch worktree with the
   entity merge (section 6). Given steps 1 and 2 this merge has no conflict
   at the entity level. A conflict here is rejected with `merge_conflict`
   and counted as a protocol bug.
4. **Check.** Run the project's check command on the merged tree, with a
   time limit. A failure is rejected with `check_failed` and the tail of the
   log. The trunk does not move.
5. **Advance.** Fast-forward the trunk, issue the receipt, release the
   claims (unless the agent asked to keep them). If the same agent has
   another landing in line, the claims stay for it and `released` is empty:
   the last one in line releases them if it lands, and keeps them if it is
   rejected, as after any rejection.

Safety properties (model checked in `spec/tla/`):

- **Exclusive.** No two agents hold dibs on the same entity at once.
- **Claimed.** Every entity changed on the trunk was held by the agent that
  landed the change at the moment it landed.
- **Green.** Every trunk commit passed the check on its own merged tree.
- **Live.** If agents stop renewing, every claim is eventually released.

## 6. Entity merge

A three-way merge that works on entities instead of lines.

1. Parse base, ours and theirs. Split each file into a sequence of chunks:
   named entities and the gaps between them.
2. Match chunks across the three versions by entity id.
3. Merge the chunk order. Entities added by both sides at the same position
   are both kept (ours first). This removes the most common false conflict
   in line merges: two people add different functions in the same place.
4. Merge each chunk: unchanged on one side takes the other side; identical
   changes are taken once; different changes to the same entity fall back to
   a line-level diff3 inside that entity only.
5. Reparse the result. If the result does not parse and all three inputs
   did, report a conflict instead of writing a broken file.

`dibs merge-driver %O %A %B %P` plugs this into `git merge` as a merge driver.

The entity merge is deliberately conservative. Its job is to make the
"no conflict if footprints are disjoint" promise true. Behavioral conflicts
between entities are the job of the check in the gate.

## 7. Receipts

One receipt per landing. Receipts form a hash chain and are signed by
`simon` with Ed25519.

```json
{
  "v": 1,
  "seq": 42,
  "prev": "b3:<hash of receipt 41, or 64 zeros for the first>",
  "ts": "2026-12-10T08:15:30Z",
  "agent": "agent-3",
  "intent": "Skip the hash table rebuild when the window is unchanged",
  "trunk_before": "<git commit>",
  "trunk_after": "<git commit>",
  "entities": [{ "id": "xdiff/xprepare.c#fn:xdl_cleanup_records", "change": "body" }],
  "check": { "cmd": "make check-xdiff", "passed": true, "duration_ms": 18422, "log_hash": "b3:..." },
  "cost": { "model": "claude-sonnet-5-5", "input_tokens": 182340, "output_tokens": 9120,
            "cache_read_tokens": 1650200, "micro_usd": 412000, "wall_ms": 301000 },
  "rejected_before": 1,
  "key_id": "b3:<hash of the public key>",
  "hash": "b3:<hash of the canonical form without hash and sig>",
  "sig": "<base64 Ed25519 signature over the raw 32 hash bytes>"
}
```

Canonical form, used for hashing:

- UTF-8 JSON, object keys sorted by code point at every level, no
  whitespace between tokens.
- Numbers are integers only. Money is in millionths of a dollar
  (`micro_usd`). No floats anywhere in a receipt.
- Strings use the shortest JSON escape: `\"`, `\\`, `\n`, `\r`, `\t`,
  `\b`, `\f`, and `\u00XX` for other control characters below 0x20.
  Everything else, including `<`, `>`, `&` and non-ASCII, is written as is.
- The `hash` and `sig` fields are removed before hashing.

Two independent implementations (Go signs, Rust verifies, the Rust verifier
also runs in the browser as WebAssembly) must agree on the vectors in
`spec/vectors/receipts.json`.

Cost numbers are reported by the agent harness from the model's own usage
counters and attributed to the next receipt by that agent. `rejected_before`
counts landings by this agent that the gate rejected since its last receipt.

## 8. Events

`simon` emits an ordered stream of events. The same records are written to
`events.jsonl`, and the dashboard replays that file exactly, so a recorded
run and a live run look the same.

```json
{ "seq": 17, "ts": "2026-12-10T08:15:30.120Z", "type": "claim.granted",
  "agent": "agent-3", "entities": ["xdiff/xprepare.c#fn:xdl_cleanup_records"],
  "data": { } }
```

An event of an agent that is a script and not a model, such as a house bot
of the public demo, carries `"scripted": true` next to `data`. The member is
absent for every other event.

| Type | Data |
| --- | --- |
| `run.start`, `run.end` | run metadata: arm, agent count, repo, trunk; `claims_required`, `check_required`, `ablation` (`none`, `no-claims`, `no-gate`, `no-claims,no-gate`) and `budget_micro_usd` (0 for none) |
| `agent.join`, `agent.leave` | name, color index, model; `scripted: true` for a script |
| `claim.granted` | intent, lease_ms; `blocked_ms` when the agent was denied or queued since its last grant |
| `claim.denied` | holders, suggestions; `reason`: `conflict`, or `budget_exhausted` once the run budget is spent (then holders and suggestions are empty) |
| `claim.queued`, `claim.released`, `claim.expired` | |
| `claim.headsup` | coupled entity, holder |
| `edit` | path, entity, lines added and removed (from the edit hook) |
| `edit.blocked` | entity, holder (an edit attempted without dibs) |
| `land.submitted` | commit, footprint, `queue_wait_ms` |
| `land.rejected` | reason: `unclaimed`, `stale`, `merge_conflict`, `check_failed`; `queue_wait_ms`, `gate_ms`, `check_ms` when the check ran |
| `land.landed` | trunk_after, receipt seq, `queue_wait_ms`, `check_ms`, `gate_ms` |
| `trunk.moved` | `trunk_before`, `trunk`: the trunk branch moved without the gate and simon rebuilt its index from it |
| `merge.conflict`, `merge.clean` | used by the plain Git arm of experiments |
| `trunk.broken`, `trunk.green` | used by the plain Git arm of experiments |
| `receipt.issued` | the receipt |
| `cost.sample` | cumulative token and micro_usd counters for one agent |
| `budget.update` | `budget_micro_usd`, `spent_micro_usd`, `remaining_micro_usd`, `exhausted`, `by_agent` (only when the run has a budget; after each cost report that changes what was spent) |

## 9. HTTP API

JSON over HTTP. All paths are under `/v1`. Agents authenticate with the
bearer token they got when they joined.

| Method and path | Purpose |
| --- | --- |
| `POST /v1/agents` | Join. Body `{name, model}`. Returns `{agent, token, color}`. |
| `DELETE /v1/agents/{agent}` | Leave. Releases all claims. |
| `GET /v1/map` | The map: entities, holders, coupling edges, trunk. Optional `?path=` prefix, `?name=` (entities with this name, or a qualified name ending in `.name`), `?held=1` (only held entities). With `name` or `held`, edges are those between listed entities. On a large repository the whole map is tens of megabytes; the command line asks for the part it needs. |
| `GET /v1/who?entity=` | Holder of one entity. |
| `POST /v1/claims` | Body `{entities, intent, wait}`. 200 granted, 409 denied (with `reason`, holders and suggestions), 202 queued. Once a run budget is spent every claim is denied with `reason: "budget_exhausted"`; claims already held stay and can still land. |
| `DELETE /v1/claims` | Body `{entities}`. Release. |
| `POST /v1/lands` | Body `{commit, keep}`. 200 landed (with receipt), 422 rejected (with reason). |
| `POST /v1/cost` | Body: cumulative counters for the calling agent. |
| `POST /v1/edits` | Body `{path, entity, added, removed}`. From the edit hook. |
| `GET /v1/receipts` | The ledger. `?after=seq`. |
| `GET /v1/pubkey` | Ed25519 public key, base64. |
| `GET /v1/events` | Server-sent events. `?after=seq` to resume. |
| `GET /v1/healthz` | Liveness: `{ok, trunk, seq, receipts, config, version, commit, mode, started, uptime_ms}`. `config` holds `branch`, `check`, `lease_ms`, `claims_required`, `check_required`, `ablation`, `budget_micro_usd`. |
| `GET /v1/budget` | `{budget_micro_usd, spent_micro_usd, remaining_micro_usd, exhausted, by_agent}`. Spent is the sum of each agent's newest cumulative `micro_usd`; a lower report than the one before counts as a restarted harness and adds to the old total. |
| `GET /v1/stats` | Blocked time per agent, queue wait and check time per landing (section 9.1). |
| `POST /mcp` | Model Context Protocol endpoint (streamable HTTP; also `GET` and `DELETE` for the session) with the same operations as tools: `dibs_map {path?}`, `dibs_call {entities, intent, wait?}`, `dibs_release {entities}`, `dibs_who {entity}`, `dibs_land {commit, keep?}`. Tools that act as an agent need `Authorization: Bearer <token>` on the connection. A denial or a rejection is a normal result (`granted: false` with `reason`, holders and suggestions; `landed: false` with `rejection`), not a tool error. House mode answers 501. |

### 9.1 Run statistics

A denial never blocks: it comes with suggestions, and an agent is free to
work elsewhere at once. What it costs is measured, not assumed.

- A **blocked spell** starts at an agent's first `claim.denied` or
  `claim.queued` after its last grant, and ends at its next
  `claim.granted`. That grant carries `blocked_ms`, the length of the
  spell. A spell also ends, without a length, when the agent leaves.
- Every landing that got its turn carries `queue_wait_ms` (time waiting for
  the gate), `gate_ms` (time from the turn to the verdict) and, when the
  check ran, `check_ms`. A successful `POST /v1/lands` answer carries the
  same three; a `land_rejected` error carries them as details.

`GET /v1/stats` folds the event log into one summary. It is computed from
events alone, so a recorded `events.jsonl` gives the same numbers.

```json
{ "seq": 120, "at": "2026-12-10T08:15:30.120Z",
  "agents": [ { "agent": "agent-2", "grants": 4, "denials": 2, "queued": 0,
                "blocked_ms": 5300, "blocked_spells": 2, "blocked_now_ms": 0,
                "landed": 2, "rejected": 1, "queue_wait_ms": 120, "check_ms": 4000,
                "micro_usd": 81000 } ],
  "blocked_ms":    { "count": 2, "total": 5300, "max": 4100, "p50": 1200, "p90": 4100 },
  "queue_wait_ms": { "count": 3, "total": 120, "max": 90, "p50": 20, "p90": 90 },
  "check_ms":      { "count": 2, "total": 4000, "max": 2100, "p50": 1900, "p90": 2100 },
  "landed": 2, "rejected": { "stale": 1 },
  "landings": [ { "seq": 88, "ts": "...", "agent": "agent-2", "commit": "...",
                  "outcome": "landed", "reason": "", "queue_wait_ms": 20,
                  "gate_ms": 2050, "check_ms": 1900 } ] }
```

`blocked_now_ms` is the length so far of a spell that has not ended. The
distributions cover finished spells and landings; percentiles are
nearest-rank. `landings` lists the newest 200 verdicts; `check_ms` is null
for a landing that was rejected before its check. `budget` is the newest
`budget.update` (`budget_micro_usd`, `spent_micro_usd`,
`remaining_micro_usd`, `exhausted`) or null.

### 9.2 House mode

`simon house` runs the public demo: a fresh sandbox repository, scripted
house bots, the web app and recorded runs, all in one process. It answers
every route above, with these house rules and additions.

| Method and path | Purpose |
| --- | --- |
| `GET /v1/house` | The house: `{mode: "house", resets_on_restart, scripted_bots, bot_model, sandbox: {repo, branch, files}, limits: {requests_per_second, burst, max_visitors, max_streams_per_client, visitor_idle_ms, visitor_land_every_ms, lease_ms}, visitors_can, runs}`. |
| `POST /v1/house/land` | Body `{entity}`, bearer token. The entity is a function, method or variable the visitor holds dibs on (not a whole file). The house writes the change itself, inside that entity: in a function or method it counts up a `_revision = N` line at the top of the body; in a variable it counts up a `_revision N` line comment at the end of the variable's last line. It commits the change as the visitor and lands it. The answer is that of `POST /v1/lands`. At most one per visitor every `visitor_land_every_ms`. |
| `GET /v1/runs` | `{runs: [{id, meta, events, bytes, arm, trace: {ok, violation, claims_checked, check_checked}}]}`. `meta` is the run's `meta.json` or null. `trace` is `simon check-trace` on the run, computed at start; a run that breaks a property is still listed, with its first violation. |
| `GET /v1/runs/{id}` | One run as above, plus `stats`, the summary of section 9.1 for the whole run. |
| `GET /v1/runs/{id}/events` | The run's `events.jsonl`, as `application/x-ndjson`. |

House rules, each with its error code:

- Names that start with `house-` belong to the bots: `403 house_rule`.
- `POST /v1/lands` and `POST /v1/cost` are closed to visitors, who never
  send commits or code: `403 house_rule`.
- At most `max_visitors` visitors at once: `503 house_full`.
- `/v1` requests are rate limited per client address, and so are open event
  streams: `429 rate_limited` with `Retry-After`.
- A visitor silent for `visitor_idle_ms` is made to leave, which releases
  its claims. Leases expire as everywhere else.
- Everything, the sandbox, the ledger and the event log included, is
  deleted when the process stops.

## 10. Command line

Core commands. Each takes `--json` and prints one JSON document.

| Command | Purpose |
| --- | --- |
| `dibs index [PATH...]` | Entities and coupling edges for files in the working tree or at `--rev`. |
| `dibs footprint --base REV [--head REV]` | Footprint between two commits, or between a commit and the working tree. |
| `dibs locate --path P --line N` | The entity that contains a line. |
| `dibs merge BASE OURS THEIRS [--path P] [-o OUT]` | Entity merge of three files. Exit 0 clean, 1 conflict. |
| `dibs merge-driver %O %A %B %P` | Git merge driver form. |
| `dibs replay --repo DIR --corpus FILE --out FILE` | Replay recorded merges (see `docs/RESULTS.md`). |
| `dibs receipt verify LEDGER --pubkey KEY` | Verify the hash chain and signatures. |

Agent commands. They read `DIBS_URL`, `DIBS_AGENT` and `DIBS_TOKEN`.

| Command | Purpose |
| --- | --- |
| `dibs join NAME` | Register and print the environment to export. |
| `dibs map [PATH]` | Who holds what. |
| `dibs call ENTITY... -m INTENT [--wait [SECONDS]] [--no-sync]` | Call dibs (`dibs claim` is the same command). A denial lists who holds what, the lease left, free entities nearby and the commands to run next. `--wait` gets in line and waits up to SECONDS (default 60) to be granted, printing how long it waited. A grant on an entity that is behind brings the worktree up to the trunk unless `--no-sync`. |
| `dibs release ENTITY...` | Give it back. |
| `dibs who ENTITY` | Who has it. |
| `dibs sync` | Bring the worktree up to the trunk. Exits 1 with the files when the merge conflicts, or when the merge worked but uncommitted changes do not fit on top of it; those are also kept in `git stash`. |
| `dibs land [-m MESSAGE] [--keep] [--no-sync]` | Commit if needed and land through the gate; after a landing, bring the worktree up to the new trunk unless `--no-sync`. |
| `dibs hook pre-edit` | Editor hook: reads a tool call on stdin and blocks edits to entities the agent has no dibs on, and edits to entities that are behind the trunk (section 4). A denial says what to do next: the free entity to take, or the `--wait` command. |
| `dibs hook post-command` | Shell hook: checks what a command changed in the worktree, the same way. A change to an entity another agent holds can be kept by waiting in line for it (then `dibs sync`) or undone. |

Entity arguments accept a full id, or a short form `name` or `path:name`
when it is unambiguous.
