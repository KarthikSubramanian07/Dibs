"""Draw the replay figures from results/replay/*.json.

Usage (from the repository root):

    uv run --project experiments/replay/analysis \
        python experiments/replay/analysis/figures.py results/replay

Reads every <repo>.json that `dibs-replay run` or `dibs-replay combine`
wrote, and writes SVG files into results/replay/figures/. Nothing is
estimated here: every number drawn is read from those files.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import matplotlib

matplotlib.use("svg")
import matplotlib.pyplot as plt  # noqa: E402
import matplotlib.ticker  # noqa: E402

plt.rcParams.update(
    {
        "font.family": "sans-serif",
        "font.sans-serif": ["Inter", "Helvetica Neue", "Helvetica", "Arial", "DejaVu Sans"],
        "font.size": 9,
        "axes.edgecolor": "#c8c8c8",
        "axes.labelcolor": "#444444",
        "axes.titlesize": 10,
        "axes.titleweight": "bold",
        "axes.titlelocation": "left",
        "xtick.color": "#666666",
        "ytick.color": "#666666",
        "axes.spines.top": False,
        "axes.spines.right": False,
        "grid.color": "#ececec",
        "grid.linewidth": 0.8,
        "svg.fonttype": "none",
        "svg.hashsalt": "dibs-replay",
        "figure.facecolor": "#ffffff",
    }
)

INK = "#191919"
MUTED = "#666666"
SERIES = {"file": "#257de0", "function": "#f47230", "git": "#00b894"}
LABEL = {
    "file": "Two topics change the same file",
    "function": "Two topics change the same function",
    "git": "Git reported a textual conflict",
}
OUTCOME = [
    ("equal", "Clean, same as the commit", "#257de0"),
    ("ws", "Clean, same ignoring whitespace", "#9cc3f0"),
    ("differs", "Clean, different from the commit", "#f47230"),
    ("conflict", "Conflict", "#d9d9d9"),
    ("error", "Error or time limit", "#6a4ce2"),
]
MIN_TOPICS = 200
ENGINE_NAME = {"git": "git merge-file", "mergiraf": "Mergiraf", "weave": "weave", "dibs": "dibs"}


def load(results: Path) -> dict[str, dict]:
    docs = {}
    for path in sorted(results.glob("*.json")):
        if path.name == "summary.json" or path.name.count(".") > 1:
            continue
        doc = json.loads(path.read_text())
        if doc.get("schema") == "dibs-replay/v1":
            docs[doc["repo"]] = doc
    return docs


def collisions(ax, collide: dict, title: str) -> None:
    curves = {
        "file": collide["granularities"]["file"]["collisions"],
        "function": collide["granularities"]["function"]["collisions"],
        "git": collide["git_conflict_windows"],
    }
    for key, pts in curves.items():
        n = [p["n"] for p in pts]
        ax.fill_between(n, [p["lo"] for p in pts], [p["hi"] for p in pts],
                        color=SERIES[key], alpha=0.15, linewidth=0)
        ax.plot(n, [p["p"] for p in pts], color=SERIES[key], linewidth=2,
                marker="o", markersize=3.5, label=LABEL[key])
    ax.set_xscale("log", base=2)
    ticks = [2, 4, 8, 16, 32, 64]
    ax.set_xticks(ticks, [str(t) for t in ticks])
    ax.set_ylim(0, 1.02)
    ax.yaxis.set_major_formatter(lambda v, _: f"{v:.0%}")
    ax.grid(True, axis="y")
    ax.set_xlabel("Topics in flight at once (consecutive merges into the main line)")
    ax.set_ylabel("Share of windows")
    ax.set_title(title, color=INK)


def fig_collisions(repo: str, doc: dict, out: Path) -> None:
    c = doc["collide"]
    fig, ax = plt.subplots(figsize=(6.4, 3.9))
    collisions(ax, c, f"{repo}: how often concurrent topics touch the same code")
    ax.legend(frameon=False, loc="lower right", fontsize=8)
    span = f"{c['span'][0][:10]} to {c['span'][1][:10]}"
    fig.text(
        0.01, 0.01,
        f"{c['topics']:,} mainline topics, {span}. Bands: 95% moving-block bootstrap.\n"
        "Function level falls back to the whole file for files without a grammar.",
        fontsize=7, color=MUTED,
    )
    fig.tight_layout(rect=(0, 0.07, 1, 1))
    fig.savefig(out / f"collisions_{repo}.svg")
    plt.close(fig)


def outcome_shares(counts: dict) -> dict[str, int]:
    return {
        "equal": counts["clean_equal"],
        "ws": counts["clean_ws_equal"] - counts["clean_equal"],
        "differs": counts["clean_differs"] + counts.get("clean_no_result", 0),
        "conflict": counts["conflict"],
        "error": counts["error"] + counts["timeout"],
    }


def fig_engines(repo: str, doc: dict, out: Path) -> None:
    common = doc["engines"]["common"]
    panels = [
        ("git_conflict", "Files git could not merge"),
        ("git_clean_sample", "Files git merged cleanly (seeded sample)"),
    ]
    panels = [(k, t) for k, t in panels if k in common]
    order = [e for e in ["git", "mergiraf", "weave", "dibs"] if e in doc["engines"]["engines"]]
    fig, axes = plt.subplots(len(panels), 1, figsize=(6.4, 1.3 + 1.05 * len(order) * len(panels)))
    if len(panels) == 1:
        axes = [axes]
    for ax, (key, title) in zip(axes, panels, strict=True):
        st = common[key]
        total = st["files"]
        for row, engine in enumerate(reversed(order)):
            shares = outcome_shares(st["per_engine"][engine])
            left = 0.0
            for okey, _, color in OUTCOME:
                w = shares[okey] / total
                if w > 0:
                    ax.barh(row, w, left=left, color=color, height=0.62,
                            edgecolor="#ffffff", linewidth=1.5)
                left += w
            clean = (shares["equal"] + shares["ws"]) / total
            ax.text(1.01, row, f"{clean:.1%} match", va="center", fontsize=8, color=INK)
        ax.set_yticks(range(len(order)), [ENGINE_NAME[e] for e in reversed(order)])
        ax.set_xlim(0, 1)
        ax.xaxis.set_major_formatter(lambda v, _: f"{v:.0%}")
        ax.set_title(f"{title}, {total:,} files", color=INK)
        ax.tick_params(axis="y", length=0)
    handles = [plt.Rectangle((0, 0), 1, 1, color=c) for _, _, c in OUTCOME]
    fig.legend(handles, [label for _, label, _ in OUTCOME], loc="lower center", ncol=3,
               frameon=False, fontsize=7.5)
    fig.text(0.01, 0.005, f"{repo}. Same files for every engine. Criss-cross merges excluded.",
             fontsize=7, color=MUTED)
    fig.tight_layout(rect=(0, 0.1, 0.92, 1))
    fig.savefig(out / f"engines_{repo}.svg")
    plt.close(fig)


def fig_pairs(docs: dict[str, dict], out: Path) -> None:
    repos = [r for r, d in docs.items() if d.get("collide")]
    if not repos:
        return
    fig, ax = plt.subplots(figsize=(6.4, 0.8 + 0.75 * len(repos)))
    rows = []
    for repo in repos:
        g = docs[repo]["collide"]["granularities"]
        for grain in ("file", "function"):
            rows.append((repo, grain, g[grain]["pair_adjacent"], g[grain]["pair_random"]))
    for i, (repo, grain, adj, rnd) in enumerate(reversed(rows)):
        color = SERIES[grain]
        ax.plot([rnd["p"], adj["p"]], [i, i], color="#d0d0d0", linewidth=2, zorder=1)
        ax.scatter([adj["p"]], [i], color=color, s=40, zorder=3, edgecolor="#ffffff", linewidth=1.5)
        ax.scatter([rnd["p"]], [i], facecolor="#ffffff", edgecolor=color, s=40, zorder=3, linewidth=1.5)
        ax.text(max(adj["p"], rnd["p"]) + 0.01, i, f"{adj['p']:.1%} next to each other, {rnd['p']:.1%} at random",
                va="center", fontsize=7.5, color=INK)
    ax.set_yticks(range(len(rows)), [f"{r}, {g}" for r, g, _, _ in reversed(rows)])
    xmax = max(max(a["p"], b["p"]) for _, _, a, b in rows) * 1.9 + 0.02
    ax.set_xlim(0, xmax)
    ax.xaxis.set_major_locator(matplotlib.ticker.MultipleLocator(0.02 if xmax < 0.16 else 0.05))
    ax.xaxis.set_major_formatter(lambda v, _: f"{v:.0%}")
    ax.set_ylim(-0.6, len(rows) - 0.4)
    ax.grid(True, axis="x")
    ax.tick_params(axis="y", length=0)
    ax.set_title("Two topics share a unit: neighbours on the main line and random pairs", color=INK)
    fig.text(0.01, 0.01, "Filled: consecutive topics. Hollow: two topics drawn from anywhere in the history.",
             fontsize=7, color=MUTED)
    fig.tight_layout(rect=(0, 0.05, 1, 1))
    fig.savefig(out / "pairs.svg")
    plt.close(fig)


def main(argv: list[str]) -> int:
    results = Path(argv[1] if len(argv) > 1 else "results/replay")
    out = results / "figures"
    out.mkdir(parents=True, exist_ok=True)
    docs = load(results)
    if not docs:
        print(f"no reports in {results}", file=sys.stderr)
        return 1
    # A collision curve needs a long history; fewer topics than this give
    # intervals that mean nothing.
    docs = {r: d for r, d in docs.items() if (d.get("collide") or {}).get("topics", 0) >= MIN_TOPICS}
    for repo, doc in docs.items():
        if doc.get("collide"):
            fig_collisions(repo, doc, out)
        if doc.get("engines") and doc["engines"].get("common"):
            fig_engines(repo, doc, out)
    fig_pairs(docs, out)
    for p in sorted(out.glob("*.svg")):
        print(p)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
