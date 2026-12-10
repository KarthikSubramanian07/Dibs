# Architecture

Dibs is small on purpose. Four parts, each in the language that earns its
place, joined by the contract in [PROTOCOL.md](PROTOCOL.md).

```
                agents (Claude Code, or anything with a shell)
                   |  dibs call / dibs land / edit hook / MCP
                   v
  +-------------------------------+        +----------------------------+
  | simon (Go)                    |  exec  | dibs (Rust)                |
  | claims and leases             +------->| entity index (tree-sitter) |
  | the gate: merge, check, land  |        | footprints                 |
  | receipts (signs)              |        | entity merge               |
  | event stream (SSE), MCP       |        | receipt verifier           |
  +---------------+---------------+        +-------------+--------------+
                  | events, map, receipts                | same verifier,
                  v                                      v compiled to wasm
  +----------------------------------------------------------------------+
  | web (TypeScript)                                                     |
  | the map, run replays, receipts ledger, results, the model            |
  +----------------------------------------------------------------------+
```

## Why these languages

| Part | Language | Reason |
| --- | --- | --- |
| `dibs` core and CLI | Rust | Parsing, merging and hashing are tight loops over bytes. tree-sitter has first-class Rust bindings. The receipt verifier compiles to WebAssembly so the browser checks signatures itself. |
| `simon` | Go | It is a coordination server: many connections, timers, a queue, child processes. One static binary, easy to run anywhere. |
| web | TypeScript | It runs in a browser. |
| model and statistics | Python | NumPy and SciPy for fits and bootstrap intervals. |
| protocol proof | TLA+ | The safety claims in the protocol are about interleavings. A model checker explores all of them. |

Two implementations of the receipt format exist on purpose. Go writes and
signs, Rust reads and verifies. A format that only one program can read is
not a format.

## Repository layout

```
crates/
  dibs-core/      entity index, footprints, entity merge
  dibs-cli/       the dibs binary: core commands, agent commands, hooks
  dibs-client/    HTTP client for simon, used by the CLI
  dibs-receipt/   receipts: canonical form, hash chain, signature checks
  dibs-wasm/      dibs-receipt compiled for the browser
  dibs-replay/    replays real merges through four engines, measures collisions
simon/          the coordinator (Go module)
web/              dashboard and public site
spec/
  tla/            TLA+ model of claims and landing
  vectors/        shared test vectors (receipts, entity ids)
model/            scaling model, fits, figures (Python)
experiments/
  replay/         merge corpus extraction (Go) and the replay fleet workflow
  collide/        live multi-agent runs, plain Git against Dibs
  bench/          runs under the OptimizationBench judge
results/          committed result files, each with provenance
docs/             this folder
```

## How a landing flows

1. The agent runs `dibs land`. The CLI commits the worktree and posts the
   commit id to `simon`.
2. `simon` asks `dibs footprint` for the entities the commit changes and
   compares them with the agent's claims.
3. `simon` merges the commit onto the trunk in a scratch worktree, with
   `dibs merge-driver` registered as the Git merge driver.
4. `simon` runs the configured check in that worktree.
5. On success it fast-forwards the trunk, signs a receipt, appends it to the
   ledger and emits events. On failure the trunk does not move and the agent
   gets the reason.

## What is measured and what is not

Every number on the site and in `results/` comes from a script in
`experiments/` or `model/` and carries its provenance: the command, the
commit of this repository, the input revision and the date. See
[RESULTS.md](RESULTS.md) and [HONESTY.md](HONESTY.md).
