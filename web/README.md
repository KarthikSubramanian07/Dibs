# DIBS on the web

The dashboard and the public site, in one app. It shows who has called dibs on
which function, what the gate is checking, and the receipt each landing
prints. It runs from plain static files, and it runs live when the coordinator
serves it.

`vite` `react` `typescript` `svg` `d3-scale` `vitest` `playwright` `webassembly`

![The map during a simulated run](docs/screenshots/map-desktop-light.png)

## Run it

```sh
pnpm install
pnpm dev          # http://localhost:5173, replays the bundled simulated runs
pnpm check        # tsc, eslint and the unit tests
pnpm build        # writes dist/: one page per route, robots.txt, sitemap.xml
pnpm preview      # serves dist/ on http://localhost:4173 the way a static host would
pnpm e2e          # builds, serves dist/ and loads every route in Chromium
```

Needs Node 24 or later (the scripts are TypeScript and Node runs them as they
are) and pnpm. The first `pnpm e2e` on a machine needs
`pnpm exec playwright install chromium`.

Other commands:

| Command | What it does |
| --- | --- |
| `pnpm simulate` | Rewrites the two simulated runs in `public/data/runs/`. Same seed, same bytes. |
| `pnpm wasm` | Builds the receipt verifier from `crates/dibs-wasm` into `src/wasm/dibs_wasm/`. Needs Rust and wasm-pack. |
| `pnpm brand` | Redraws the favicon, the touch icons and the social card from the wordmark. |
| `pnpm screenshots` | Retakes every picture in `docs/screenshots/` from `dist/`. |
| `DIBS_URL=http://localhost:7420 pnpm dev` | Proxies `/v1` to a running coordinator, for live mode during development. |
| `SITE_URL=https://example.org pnpm build` | Sets the public address used in canonical links, Open Graph, the sitemap, robots.txt and the live-map links. The default is https://dibs-vc.replit.app, set once in `src/origin.ts`. |

## The views

| Route | What is there |
| --- | --- |
| `/` | The published bill (one agent $5.25, thirty-two agents $202.75, same answer) with its source, "the collaboration protocol for machines", the scale of the work in large numbers (merges and codebases from `results/replay/fleet`, states checked from `results/tla`, tests and lines counted from the repository at build time), a replay of the map, the three rules, how often changes in flight share a file or a function in each replayed repository (searchable, ranked, with the measured curves), a way to try it, the other results, one section on where dibs loses today (the merge engines, the task overlap verdict, and a link to docs/HONESTY.md) and how it is built. |
| `/map` | The map: one lane per file, one block per function, sized by lines. The gate, the agents, the meters for spend and blocked time, and the latest receipt sit beside it. `/chart` still answers. |
| `/compare` | The same tasks twice on one clock: agents on plain Git, and agents that call dibs. |
| `/receipts` | The ledger as printed tickets. The browser verifies every one, and you can edit a receipt and watch it fail. |
| `/results` | Every result file the experiments have written under `../results/`, each with the command that made it, and a dashed "not run yet" card for each one that has not. Below that, collision curves and conflict outcomes from replayed history. |
| `/model` | The scaling law with two sliders. When `results/model/fits.json` exists, any of its published speedup curves can be drawn as points with the sliders set to that curve's fit, next to a table of how well each law predicted a point it was not shown. |

Query parameters on `/map` and `/compare`:

- `?run=<id>` picks a recorded run. `?run=live` follows the coordinator.
- `?pair=<id>` picks a pair of runs on `/compare`.
- `?t=<seconds>` opens the run paused at that moment. A link with `?t=` points
  at one exact frame, which is also how the screenshots stay the same every time.

## How it is put together

```
events (PROTOCOL section 8)
   │
   ├── live:   GET /v1/map, then EventSource /v1/events?after=<seq>
   └── replay: data/runs/<id>/meta.json + events.jsonl
                     │
               state/reducer.ts      pure: (ViewState, Event) -> ViewState
                     │
               state/selectors.ts    lanes, holders, totals
                     │
        chart/  views/  viz/         SVG drawn by hand
```

One reducer drives both modes. Live mode feeds it events as they arrive.
Replay mode folds a file through it, keeps a checkpoint every 64 events, and
moves a cursor so that scrubbing backwards costs at most 64 steps.

| Folder | Holds |
| --- | --- |
| `src/protocol/` | The wire types, a decoder that tolerates fields it does not know, and canonical JSON for receipts. |
| `src/state/` | The reducer, selectors, and the sentences the ticker prints. No React. |
| `src/playback/` | The timeline with checkpoints, the shared clock, and the live connection. |
| `src/chart/` | The map, the gate, the agents table, the ticker and the tickets. |
| `src/viz/` | A line chart with a legend, end labels, a crosshair readout, arrow keys and a table of the numbers. |
| `src/model/` | The scaling law as plain functions. |
| `src/verify/` | The loader for the WebAssembly verifier. |
| `src/views/` | One file per route. |
| `src/styles/` | Design tokens and base styles. Plain CSS with custom properties, no kit. |
| `scripts/` | The simulator, the page writer, the static server, the brand assets and the screenshots. |
| `tests/` | Browser smoke tests and the hand-written fixtures they use. |

Routing is by path. The build writes a copy of the shell for each route with
its own title, description and canonical link, so every address answers as a
static file, plus a `404.html` for the rest.

## Live mode and "try it"

When a coordinator answers `/v1/healthz`, `/map?run=live` follows it: the map
from `GET /v1/map`, then every event from the `/v1/events` stream through the
same reducer the replays use. The meters count spend from `cost` events and
blocked time the way Simon's `/v1/stats` does (a spell runs from an agent's
first denial or queued answer to its next grant).

Beside the live map, "Try it" lets a visitor join as an agent
(`POST /v1/agents`), call dibs on a function (`POST /v1/claims`), see who holds
a taken one and what is free nearby, and release or leave. When Simon's health
says it runs the house sandbox, the same view also offers to land the claimed
function through the gate (`POST /v1/house/land`) and says that the house bots
are scripted. The seat lives in session storage only.

By default the page talks to the Simon that served it. Build with
`VITE_SIMON_URL=https://simon.example` to read a Simon at another address; that
mode watches only, because Simon does not accept cross-origin writes.

## Measured results

`scripts/sync-results.ts` runs before every build and dev server. It copies the
files the experiments write under `../results/` into `public/data/measured/`
(ignored by Git) and writes an index with each file's size, SHA-256 and time:

| Copied | From |
| --- | --- |
| `replay/fleet/headcount.json` | derived headcounts of each replayed repository |
| `tla/summary.json` | the TLC model check |
| `model/*.json` | the scaling model fits (`model/dibs_model`) |
| `bench/*.json` | OptimizationBench runs |
| `runs/index.json`, `runs/<id>/meta.json`, `runs/<id>/events.jsonl` | recorded runs, listed ahead of the bundled simulated ones |

Three result files are too large or too detailed for a browser (the history
replay summary is about 13 MB), so `scripts/replay-digest.ts` writes a small
digest of each instead. A digest names its source file and that file's
SHA-256, and copies numbers; it never computes new ones.

| Digest | From | Holds |
| --- | --- | --- |
| `replay/digest.json` | `replay/summary.json` | engine counts on Git-conflicted files, same-function overlap, collision curves, counts |
| `replay/fleet/digest.json` | `replay/fleet/summary.json` | fleet totals, summed engine counts, each repository's curves |
| `replay/fleet/conflicts-digest.json` | `replay/fleet/conflicts.json` | of the real conflicts in parsed languages, how many sat inside one function, pooled over the full replays and with the sampled repositories, and how often Git merged a same-function overlap cleanly anyway |
| `collide/digest.json` | `collide/summary.json` | each real cell of the collide experiment (arm, agents, seed, model, agents that landed, share of spend wasted), with simulated and aborted cells left out |
| `tasksurface/digest.json` | `tasksurface/summary.json`, `prereg.json` | the experiment's verdict and one line summary in its own words, each task's editable functions, the team it holds and its published speedup, and when it was preregistered |
| `repo/digest.json` | the Git checkout itself | tests and lines of source, counted by `scripts/repo-digest.ts` under rules written into the digest, and the commit they were counted at |

Results reads only that index. A file that is not there gives a "not run yet"
card, never a number. Set `DIBS_RESULTS_DIR` to sync from somewhere else.

## Data and honesty

The site draws a dataset only when its file exists and decodes. A missing file
gets a plain empty state that says which file is missing. Nothing is filled in.

Every dataset carries its provenance:

```json
{ "kind": "recorded", "source": "...", "commit": "...", "date": "...", "command": "..." }
```

When `kind` is `"synthetic"`, a red SIMULATED stamp appears wherever that data
is drawn, and receipts print "simulated run" on the ticket itself.

| File | Shape |
| --- | --- |
| `public/data/runs/index.json` | `RunIndex`: the runs, and pairs of runs for Compare. |
| `public/data/runs/<id>/meta.json` | `RunMeta`: task, provenance, the starting map, and the public key of the receipts. |
| `public/data/runs/<id>/events.jsonl` | One protocol event per line, in `seq` order. |
| `public/data/results/collisions.json` | `CollisionResult` |
| `public/data/results/conflicts.json` | `ConflictResult` |
| `public/data/results/summary.json` | `SummaryResult`: headline numbers for the home page. |
| `public/data/results/model.json` | `ModelData`: published points and fits. |

The shapes are in [`src/data/schema.ts`](src/data/schema.ts). Two files are
written for you:

- `data/results/index.json` lists the result files that exist. The build
  writes it from the contents of `public/data/results/`, and the dev server
  answers it the same way. The site asks for a result only when the list names
  it, so a missing result never shows up as a failed request.
- `public/v1/healthz` holds `{"static":true}`. The site asks `/v1/healthz` to
  learn whether a coordinator is behind it. A static host answers with this
  file and the site stays in replay mode. The coordinator answers with its own
  body and the site offers the live chart.

The two bundled runs come from `scripts/simulate-run.ts`. Its agents, tasks,
timings and costs are invented from a seed. Its mechanics follow the protocol:
claims are exclusive, denials name the holder and suggest free work, and the
receipts are hashed with BLAKE3 and signed with Ed25519 over canonical JSON.
The Rust verifier accepts them, which is a useful check that two
implementations agree on the format. The signing key is derived from the seed
and is a fixture, not a secret.

## The verifier

Receipts are checked by the Rust crate `crates/dibs-wasm`, compiled to
WebAssembly (about 200 KB, 87 KB gzipped). The build output is committed in
`src/wasm/dibs_wasm/` so every static build carries it; `pnpm wasm` rebuilds
it, and `src/verify/wasm.test.ts` runs that exact module against the
protocol's test vectors and the bundled runs, including a forged receipt that
must fail.

If the package is ever missing the build still succeeds and the Receipts view says "Verifier not
loaded", stamps every ticket NOT CHECKED, and makes no claim about any
receipt. There is no second verifier in JavaScript, on purpose: a fallback
that could disagree with the real one would be worse than none.

## Design

White, near black, one grey and one accent, `#1F3BFF`. The accent is a single
token, `--accent` in `src/styles/tokens.css`, and the brand assets read it
from there. It marks the one thing to look at: the last line of the headline,
the band with the three rules, the try-it button, and on the map a function
someone has called dibs on. White on the accent is 6.71 to 1. On the dark page
the accent itself is only 2.91 to 1, so text and thin lines in the accent use
`--accent-ink`, the same blue lifted toward white in the dark theme (4.64 to
1); fills behind white text keep the accent. The dark theme is otherwise the
same system inverted.

Type is self-hosted and open licensed (SIL OFL, licenses in `public/fonts/`):
Bricolage Grotesque for the wordmark, headlines and big numbers, Inter for
text, Geist Mono for code and data only. The wordmark is the word `dibs` set
in Bricolage Grotesque 700 with its letters untouched, tracked so no two
letters touch at any size used.

Each agent gets one of eight colors, assigned in order of first appearance
and never reused for anything else. The first three, which the house bots
wear, are calm and dark enough for white labels: teal, terracotta and plum,
told apart under color blindness by their lightness. The agent you are, or
the one a presentation follows, is drawn in the accent instead, the one blue
no other agent may use. The other five were found by search around those
three, with blue hues and the red of a refusal left out. `node
scripts/palette.ts` measures the set, and `scripts/palette.test.ts` fails the
build if it drifts. Distances are OKLab times 100, smallest over all 28 pairs:

| Theme | Normal vision | Protanopia | Deuteranopia | Nearest agent to the accent | Weakest label on an agent color |
| --- | --- | --- | --- | --- | --- |
| Light | 13.7 | 11.4 | 11.4 | 25.7 | 4.60 to 1 |
| Dark | 11.0 | 9.0 | 9.0 | 28.2 | 4.52 to 1 |

The dark set gives up a little separation (the floors there are 10.5 and 8.5
against 13 and 11 in light) to keep the house colors calm and free of blue.
Color is never the only signal. Held blocks carry the holder's name, the
plain Git chart hatches blocks that two agents edited, and every chart has a
table of its numbers.

The app honors `prefers-reduced-motion`: the home replay stands still on a
busy moment, and tickets, notes and denials appear without movement. Every
block of the map can be reached with the arrow keys.

## Presentation mode

Two pages have a mode for showing Dibs on a call or a stage, sized to read at
1280 by 720 after video compression. The navigation is hidden and the type
is larger.

| Address | What it does |
| --- | --- |
| `/map?present=1` | Five steps, one per press of next: join as an agent, call dibs on a function a bot holds and be refused by name, call dibs on a free one, land it through the gate, read its receipt. |
| `/receipts?present=1` | The newest receipt, checked in the browser, one large "Forge the cost" button that makes the check fail, and Reset. |

Next is the button, the N key, the right arrow, or a message from the page
that frames this one, from any origin:

```js
frame.contentWindow.postMessage({ type: 'dibs-present', action: 'next' }, '*');
```

Restart leaves Simon, which releases every claim, and starts over. The steps
pick their functions from the live map at the moment they run, and retry
when the house moves under them: a bot that lets go a moment before the call,
another visitor who takes the free function first, a lease that ran out
while the presenter talked, or the house's limit of one landing per visitor
every 10 seconds. The presenter joins as `visitor-wren`, or a numbered form
of it when someone else has that name. When no coordinator answers, both
pages run on the recorded house run under a banner that says so. The pages
send no `X-Frame-Options` or `frame-ancestors`, so another origin can frame
them.

`pnpm e2e:house` runs the sequence against a real `simon house`, including two
presenters at once. It needs Go and the release `dibs` binary (see
`scripts/house-server.ts`).

## Screenshots

`docs/screenshots/` holds every view at 1440x900 and at phone width, in both
themes, taken by `pnpm screenshots` from `dist/`. The `live-` pictures were
taken against a running `simon house` sandbox, with a visitor who joined and
called dibs from the page. The files named `-fixture` show Results, Model and the home page
filled from the hand-written fixtures in `tests/fixtures/results/`. Those
numbers are made up to exercise the layout. They are labeled synthetic and
the pictures carry the SIMULATED stamp.

## Serving it

Any static host works. Serve `dist/`, answer `/map` with `map/index.html`
or `map.html` in the usual way, and answer unknown paths with `404.html`.

Behind the coordinator, the API must win over the files: route `/v1/*` to the
handlers first, then fall back to `dist/`.

### On Replit

The public copy runs on Replit at https://dibs-vc.replit.app, and the home
page's "Built on Replit" section lists what it uses there. Each item can be
checked in the repository:

| What | Where to check it |
| --- | --- |
| An import of this GitHub repository | `[gitHubImport]` in `../.replit` |
| One `.replit` file for the workspace Run button and the published app | `../.replit`, `../scripts/replit-build.sh`, `../scripts/replit-run.sh` |
| Published on a Reserved VM, so Simon and the house bots run between visits | `deploymentTarget = "gce"` in `../.replit` |
| Leases judged on every request, so a host that pauses the app loses nothing | `../simon/api/api.go`, `--sweep-every` in `../simon/README.md` |

MIT licensed. Built by Karthik Subramanian.
