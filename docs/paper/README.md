# The paper

**The Coordination Cost of Agent Teams: What a Codebase's History Can and
Cannot Tell You, and a Protocol for the Rest.** Two columns, eight pages of
body, then references and two appendices. Read [`paper.pdf`](paper.pdf).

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

## Results that are still arriving

Three inputs may land after this version. Each appears in the paper as
"in progress", with no numbers, until its files exist; rerun `build.sh` and
the paper picks it up.

| Input | Files | Status in this build |
| --- | --- | --- |
| Replay fleet | `results/replay/fleet/summary.json`, `headcount.json` | see `fleet.status` in `SOURCES.md` |
| Task-surface test | `results/tasksurface/prereg.json`, `summary.json` | see `ts.status` |
| Live experiment | `results/collide/summary.json`, `vs_prereg.json` | see `collide.status` |

The task-surface section reads a top-level `verdict` string from
`results/tasksurface/summary.json`. If that file uses another shape, the
build says "results present, not yet read into the paper" instead of
guessing.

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
