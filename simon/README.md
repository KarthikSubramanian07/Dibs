# simon

The coordinator of Dibs. A maître d' keeps the seating chart, decides who
gets which table and does not let two parties sit at the same one. `simon`
does that for one Git repository and a team of agents:

- it keeps the **claims**: who has dibs on which function, until when;
- it runs **the gate**: one landing at a time through claims, freshness,
  merge and check, and only then does the trunk move;
- it signs a **receipt** for every commit that lands and chains them into a
  ledger;
- it tells everyone what happened, as an ordered **event stream**.

The contract is [docs/PROTOCOL.md](../docs/PROTOCOL.md), sections 4, 5, 7, 8
and 9. This file covers how to run the daemon and where the contract leaves
a choice.

`go` `git` `coordination` `leases` `ed25519` `blake3` `server-sent-events`

## Run it

You need Go 1.27, Git, and the `dibs` binary from this repository. `simon`
never parses source code. It asks `dibs` for the entity index and for
footprints.

```sh
cd simon
go build -o simon ./cmd/simon
./simon --repo /path/to/repo --check 'make test'
```

Then, from another shell:

```sh
curl -s localhost:8080/v1/healthz
curl -s -X POST localhost:8080/v1/agents -d '{"name":"ann","model":"some-model"}'
curl -N localhost:8080/v1/events
```

`GET /v1/healthz` answers with the build and the setup:

```json
{ "ok": true, "trunk": "4f1c...", "seq": 42, "receipts": 3,
  "config": { "branch": "main", "check": "make test", "lease_ms": 120000,
              "claims_required": true, "check_required": true, "ablation": "none" },
  "version": "v0.2.0", "commit": "69f7823...", "mode": "standard",
  "started": "2026-12-10T08:00:00.000Z", "uptime_ms": 5120 }
```

Build with `-ldflags "-X main.version=v0.2.0"` to set the version. The
commit comes from the Go toolchain's Git stamp, or `-X main.commit=...`.

Stop it with Ctrl-C. It ends the event streams, waits for a landing that is
in progress, and exits. A second Ctrl-C does not wait.

## Configuration

| Flag | Default | Meaning |
| --- | --- | --- |
| `--repo` | `.` | The Git repository to coordinate. |
| `--trunk` | `main` | The branch that commits land on. |
| `--check` | none, required | Shell command that must pass on the merged tree. Use `--check true` to accept everything. |
| `--check-timeout` | `10m` | How long the check may run. A check that runs out of time is a failed check. |
| `--lease` | `120s` | How long a claim lasts without a request from its holder. |
| `--listen` | `127.0.0.1:8080` | Address to serve on. Use `:8080` to accept other hosts. |
| `--data` | `dibs/` in the Git directory | Where the event log, the ledger and the key live. |
| `--static` | none | Directory with the built web app, served at `/`. The web app's routes get `index.html`; other paths that are not files get `404.html` with status 404. |
| `--dibs` | `$DIBS_BIN`, then `dibs` on `PATH` | The `dibs` binary. |
| `--merge-driver` | `dibs` | `dibs` for the entity merge, `git` for Git's line merge, or a merge driver command with `%O %A %B %P`. |
| `--keep-scratch` | off | Reuse one scratch worktree for all landings, so an incremental build stays warm. |
| `--budget-micro-usd` | `0` | Run budget in millionths of a dollar, summed from the agents' cost reports. Each report that changes the total emits `budget.update`. Once it is spent, every claim is denied with `reason: "budget_exhausted"`; work already claimed can still land. `0` means no budget. |
| `--no-claims` | off | Ablation: the gate lands commits without asking whether the agent holds dibs on what they change. Freshness, merge and check still apply. |
| `--no-gate` | off | Ablation: claims are enforced, but commits land without the check. `--check` becomes optional. The receipt records the skip with an empty `cmd` and `passed: false`, never as a pass. |
| `--log-format` | `text` | `text` or `json`. One structured line per request (method, path, status, duration): changes at info level, reads at debug level, server errors at error level. Tokens and bodies are never logged. |
| `--log-level` | `info` | `debug`, `info`, `warn` or `error`. |
| `--sweep-every` | `1s` | How often leases are expired in the background. `0` turns the ticker off. Expiry never depends on it: every request, and every heartbeat of an open event stream, judges leases against the clock first, so a host that pauses the process between requests loses nothing. |

`SIMON_SIGNING_SEED` supplies the Ed25519 seed as 64 hex digits or as
base64. Without it, a key is made on first start and stored in the data
directory with mode 0600. The seed is never logged, and the variable is
removed from the environment before any child process starts.

The data directory holds:

| File | Content |
| --- | --- |
| `events.jsonl` | Every event, one per line. The dashboard replays this file. |
| `receipts.jsonl` | The ledger. `dibs receipt verify` reads it. |
| `signing.key` | The signing seed, unless it came from the environment. |
| `scratch/` | Worktrees the gate merges and checks in. |

Three things to know before you point it at a real repository:

- The gate moves the trunk with `git update-ref`. A work tree that has the
  trunk branch checked out is not updated and falls behind. Use a bare
  repository, or keep the main work tree on another branch. `simon` warns
  at start if it sees this.
- The check runs code from the commit, as the user that runs `simon`. Give
  that user nothing it should not lose.
- `--listen :8080` lets anyone who can reach the port join as an agent.

## House mode: the public demo

```sh
simon house --port "$PORT" --web web/dist --runs runs/published --dibs ./dibs
```

One static binary and Git on the host. On start it creates a sandbox
repository in a temporary directory (a small Python pantry service), starts
scripted house bots on it, loads the recorded runs and serves the web app.
Visitors join from the browser and call dibs on real functions next to the
bots. Nothing is kept: a restart begins from a fresh sandbox.

- **Scripted bots, labeled.** `house-ada`, `house-lin` and so on are scripts
  with no model behind them. They join with the model name
  `scripted house bot (no model)`, and every one of their events carries
  `"scripted": true`. They call dibs (sometimes on a taken function, to show
  a denial and its suggestions), report an edit, land through the gate and
  rest.
- **No code from visitors.** A visitor holding dibs on a function or a
  variable can ask `POST /v1/house/land`; the house writes the change
  itself and lands it through the real gate. In a function it is a
  `_revision = N` line at the top of the body; on a variable it is a
  `# _revision N` comment at the end of its last line, so the change stays
  inside the entity the visitor holds.
  `POST /v1/lands` and `POST /v1/cost` are closed to visitors.
- **The gate's check reads, never runs.** The merged tree must index with no
  parse errors: `dibs index --json` with zero `error_nodes`.
- **Limits.** Per-address rate limit and event stream cap, a cap on
  visitors, idle visitors removed after ten minutes, leases of 60 seconds.
- **Recorded runs.** Every subdirectory of `--runs` with an `events.jsonl`
  (and optionally `meta.json`) is served at `/v1/runs`. Each run is put
  through `check-trace` at start, and the verdict is part of the listing.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port` | none | Listen on this port on every interface. Takes precedence over `--listen`. |
| `--listen` | `127.0.0.1:8080` | Address when `--port` is not given. |
| `--web` | none | Built web app. The web app's routes get `index.html`; other paths that are not files get `404.html` with status 404. |
| `--runs` | none | Directory of recorded runs. |
| `--dibs` | `$DIBS_BIN`, then `dibs` on `PATH` | The `dibs` binary. |
| `--bots` | `3` | Number of house bots, up to 6. |
| `--lease` | `60s` | Claim lease in the sandbox. |
| `--seed` | from the clock | Seed for the bots' choices. |
| `--rate`, `--burst` | `5`, `30` | API requests per second per client address, and the burst. |
| `--max-visitors` | `40` | Visitors joined at once. |
| `--visitor-idle` | `10m` | Remove a visitor after this long without a request. |
| `--trust-proxy` | `true` | Take the client address from the last `X-Forwarded-For` entry, which is the one the platform's proxy wrote. |
| `--log-format` | `json` | As above. |

Build it for a Linux host with:

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w -X main.version=$(git describe --tags --always)" -o simon-linux-amd64 ./cmd/simon
```

## Check a recorded run

```sh
simon check-trace runs/collide/r1/events.jsonl
simon check-trace --stats --complete runs/collide/r1/events.jsonl
```

`check-trace` replays an event log and asserts, at every event:

- **Exclusive**: no two agents held dibs on the same entity at once.
- **Claimed**: every landed change was covered by the lander's claims, and
  every edit the hook allowed was on an entity the agent held. Skipped for a
  run whose `run.start` says `claims_required: false`, or with `--no-claims`.
- **Green**: every trunk advance has a receipt whose check passed, and the
  trunk never moved outside the gate. For a run that recorded
  `check_required: false`, or with `--no-gate`, only the second half holds.
- **Live**, with `--complete`: nothing is still held or queued at the end.

It exits 1 at the first violation and prints it (`--all` prints every one).
A log of the plain Git arm of an experiment has no coordinator to vouch for
claims or checks; only the log's own consistency is checked. `--stats`
prints the same summary as `GET /v1/stats`.

## The API

All of section 9, as JSON. A few shapes that the protocol leaves open:

- **Errors** are `{"error": {"code", "message", ...}}`. The code is stable.
  A denied claim (409, `claim_denied`) adds `holders` and `suggestions`. A
  rejected landing (422, `land_rejected`) adds `reason`, `entities`, `files`,
  `log_tail` and `timed_out` as they apply.
- **`merge_conflict`** covers one more case than a textual conflict. After
  the merge, the gate computes the footprint from the old trunk to the merged
  tree and compares it with the footprint of the commit. If the merge dropped
  the change or touched another entity, the landing is rejected with the
  entities that differ and a `detail`. The receipt lists the footprint from
  `trunk_before` to `trunk_after`, which anyone can compute again.
- **`POST /v1/claims`** accepts `wait_ms` next to `wait`: hold the request
  open for that long, at most half a lease, and answer 200 if the claim
  comes through. Posting the same request again keeps the place in line.
- **`POST /v1/edits`** answers 200 `{"allowed": true}` when the agent has
  dibs on the entity and 409 `edit_blocked` with the holder when it does not.
  An edit hook can act on the status alone.
- **`GET /v1/events`** sends each event as an `id:` line and a `data:` line,
  with no event name, so a browser's `EventSource` gets everything in
  `onmessage` and resumes by itself. `?after=seq` and `Last-Event-ID` both
  work. Without either, the stream starts at the first event. An idle stream
  sends a comment line every 15 seconds.
- **`GET /v1/receipts`** returns `{"receipts": [...]}` with the stored bytes
  of each receipt. `?format=jsonl` gives the ledger file form.
- **`GET /v1/map`** carries `seq`, the newest event the chart reflects, so a
  client can load the chart and then follow the stream from there.
- **`/mcp`** is the Model Context Protocol endpoint, streamable HTTP, built
  on the official Go SDK. Its tools are `dibs_map`, `dibs_call`,
  `dibs_release`, `dibs_who` and `dibs_land`, each a thin layer over the
  same `coord.Coordinator` method as the HTTP route. Join with
  `POST /v1/agents` and send the token as the `Authorization` header of the
  MCP connection. A denial or a rejection is a result with its reason, not a
  tool error. House mode leaves it off (501).

Times are UTC with milliseconds. In events and responses `trunk` is always a
commit, and `branch` is the name of the branch.

One event type is not in the protocol table: `index.error`. It is emitted
when the entity index cannot be rebuilt after a landing. The old index stays
in use for suggestions and heads-ups. Claims and the gate do not depend on it.

## How it is put together

| Package | Job |
| --- | --- |
| `entity` | Entity ids: parsing, the whole-file entity, the conflict rule. |
| `claims` | The claim table: leases, the first-in first-out queue, freezing during a landing. |
| `coupling` | The coupling graph: neighbors for heads-ups, nearby free entities for suggestions. |
| `core` | The view of the `dibs` binary. `Exec` runs it. `Fake` understands a toy language for tests. |
| `receipt` | Canonical JSON, BLAKE3, Ed25519, the hash chain, the ledger file, the key file. |
| `events` | The ordered event log: file, in-memory ring, wake-ups for stream readers. |
| `cost` | Cumulative cost reports turned into the per-receipt difference. |
| `gitx` | Running Git with a clean environment. |
| `gate` | The gate: turnstile, footprint, freshness, merge in a scratch worktree, check, advance. |
| `coord` | The coordinator: one Go method per operation, no transport. |
| `api` | HTTP handlers, bearer tokens, server-sent events, the static web app, request logs. |
| `mcpapi` | The MCP tools over streamable HTTP. |
| `stats` | Blocked time, gate queue wait and check time, folded from events. |
| `house` | House mode: the sandbox, the scripted bots, recorded runs, house rules. |
| `cmd/simon` | Flags, files, signals, `check-trace`, `house`. |
| `internal/audit` | Replays an event log and checks the four safety properties. |
| `sim` | The simulation test. |

State lives in memory and in the two append-only files. Claims do not
survive a restart, which is safe: an agent that still wants an entity asks
again. The ledger and the event numbering continue where they stopped.

## Tests

```sh
cd simon
gofmt -l . && go vet ./...
go test -race -p 2 ./...
```

The tests use real Git repositories in temporary directories and the fake
core, so they need Git but not the Rust toolchain. `receipt` also runs the
shared vectors in `spec/vectors/receipts.json` when that file exists.

The simulation in `sim` plays scripted agents against the real HTTP server:
they claim, edit, land, go quiet past their lease, leave and come back, and
some of them cheat. Afterwards `internal/audit` checks the event log for
Exclusive, Claimed, Green and Live, and the test checks the trunk itself
against the ledger with Git. One run uses a single thread and a manual
clock, and the same seed gives the same event log byte for byte. A second
run puts every agent in its own goroutine under the race detector.

```sh
SIMON_SIM_SEED=42 SIMON_SIM_STEPS=2000 go test -run TestSimulation -v ./sim/
```
