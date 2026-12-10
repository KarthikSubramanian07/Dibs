# Replay analysis

Draws the figures of the merge replay from the reports that `dibs-replay`
writes. Every number in a figure is read from `results/replay/<repo>.json`;
nothing is fitted or estimated here.

```sh
# from the repository root
uv run --project experiments/replay/analysis \
    python experiments/replay/analysis/figures.py results/replay
```

Output, in `results/replay/figures/`:

| File | What it shows |
| --- | --- |
| `collisions_<repo>.svg` | For windows of N consecutive topics merged into the main line: the share in which two topics changed the same file, the same function, and the share that contained a merge git could not complete. Bands are 95 % moving-block bootstrap intervals. |
| `engines_<repo>.svg` | The four merge engines on the same files: files git could not merge, and a seeded sample of files git merged cleanly. Each bar splits into clean and equal to the commit, clean and equal ignoring whitespace, clean but different, conflict, and error. |
| `pairs.svg` | Two topics next to each other on the main line against two topics drawn from anywhere in the history: how often they share a file or a function. |

How the reports are made is described in `results/replay/README.md`.
