# The paper

**The Coordination Cost of Agent Teams: What a Codebase's History Can and
Cannot Tell You, and a Protocol for the Rest.** Two columns, about ten pages
of body, then references and two appendices. Read [`paper.pdf`](paper.pdf).

It reports, each with its limits beside it: a headcount for every repository
the replay fleet returned; a pre-registered task-surface test that failed;
the anatomy of real merge conflicts from every merge of the fleet's
repositories, with four merge engines on them; the Dibs protocol and its TLA+
model; and the pre-registered live cells with real agents, scored against
their predictions. The counts are in the paper, generated from the result
files.

## How it is built

No number in the paper is typed by hand. `make_inputs.py` reads the result
files of this repository, writes every printed number to
`build/numbers.json`, draws the figures into `build/`, and writes
[`SOURCES.md`](SOURCES.md): one row per number with the file and field it
came from, and the SHA-256 of every file read. `paper.typ` (Typst) prints
numbers only through that file and stops with an error on a missing key.

```
docs/paper/build.sh            # numbers, figures, SOURCES.md, paper.pdf, page images
docs/paper/build.sh --no-png   # the same without page images
```

It needs `uv` (the Python environment in `model/`), `typst`, and `pdftoppm`
for the page images in `build/pages/` (not committed).

## Results that may still change

`results/replay/fleet/conflicts.json` (the conflict anatomy and the four
engines) was still being extended when this version was built. The paper
reads it at build time and prints the commit it was read at (key
`conflicts.commit` in `SOURCES.md`). After it freezes, rebuild from the
repository root:

```
docs/paper/build.sh
```

`make_inputs.py` retries a result file that is mid-rewrite, hashes exactly
the bytes it parsed, and fails rather than guess when a file changes shape.
Where the prose states an ordering in words (for example, which merge engine
resolves the most), `paper.typ` checks it against the numbers and stops the
build if the data no longer says so.

Any input that is missing appears as "in progress", with no numbers:

| Input | Files | Status key in `SOURCES.md` |
| --- | --- | --- |
| Replay fleet, headcount | `results/replay/fleet/summary.json`, `headcount.json` | `fleet.status` |
| Replay fleet, conflicts | `results/replay/fleet/conflicts.json` | `conflicts.status` |
| Task-surface test | `results/tasksurface/prereg.json`, `summary.json` | `ts.status` |
| Live experiment | `results/collide/summary.json`, `vs_prereg.json`, `line_merge_replay.json` | `collide.status` |

## Files

| File | What it is |
| --- | --- |
| `paper.typ` | The paper |
| `refs.bib` | References, each with a public URL or DOI |
| `make_inputs.py` | Reads results, writes numbers, figures and `SOURCES.md` |
| `build.sh` | Runs both and renders the PDF |
| `build/numbers.json` | Every printed number, by key, plus the tables |
| `build/fig_*.svg` | Figures (matplotlib, from the same result files) |
| `SOURCES.md` | Where each number came from |
| `tests/` | Checks of `make_inputs.py` against the result files (`uv run --project model python -m pytest docs/paper/tests`) |
