"""SVG figures for ``results/model/figures``. One style for all of them: white
background, thin marks, grey axes, text in text colours, a fixed colour per
law and per model."""

from __future__ import annotations

import logging
import textwrap
from pathlib import Path
from typing import Any

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

from .frontier import TASK_TITLES, TASKS, capacity

logging.getLogger("matplotlib.font_manager").setLevel(logging.ERROR)

INK = "#191919"
INK_2 = "#666666"
GRID = "#e8e8e8"
AXIS = "#bdbdbd"
SURFACE = "#ffffff"
SLOTS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17"]
LAW_STYLE = {
    "amdahl": {"color": SLOTS[0], "ls": (0, (4, 2)), "label": "Amdahl"},
    "usl": {"color": SLOTS[1], "ls": "-", "label": "USL, per curve"},
    "collision": {"color": SLOTS[2], "ls": (0, (1, 1.5)), "label": "Collision law, joint"},
}
MODEL_ORDER = ["opus", "sonnet", "astra62", "sol61", "astra6", "luna"]
MODEL_MARKERS = ["o", "s", "D", "^", "v", "P"]


def _style() -> None:
    plt.rcParams.update(
        {
            "font.family": ["Inter", "Helvetica Neue", "Helvetica", "Arial", "DejaVu Sans"],
            "font.size": 9,
            "axes.edgecolor": AXIS,
            "axes.labelcolor": INK_2,
            "axes.titlecolor": INK,
            "axes.titlesize": 9,
            "axes.titleweight": "bold",
            "axes.facecolor": SURFACE,
            "axes.grid": True,
            "axes.spines.top": False,
            "axes.spines.right": False,
            "grid.color": GRID,
            "grid.linewidth": 0.6,
            "xtick.color": INK_2,
            "ytick.color": INK_2,
            "xtick.labelsize": 8,
            "ytick.labelsize": 8,
            "legend.frameon": False,
            "legend.fontsize": 8,
            "figure.facecolor": SURFACE,
            "savefig.facecolor": SURFACE,
            "svg.fonttype": "none",
            "svg.hashsalt": "dibs-model",
            "lines.linewidth": 1.6,
        }
    )


def _save(fig: plt.Figure, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fmt = path.suffix.lstrip(".")
    meta = {"Date": None} if fmt == "svg" else {}
    fig.savefig(path, format=fmt, bbox_inches="tight", metadata=meta, dpi=150)
    plt.close(fig)


def _xaxis(ax: plt.Axes) -> None:
    ax.set_xscale("log", base=2)
    ax.set_xticks([1, 8, 16, 32])
    ax.set_xticklabels(["1", "8", "16", "32"])
    ax.minorticks_off()


def _caption(fig: plt.Figure, text: str, y: float = -0.01) -> None:
    width = int(fig.get_figwidth() * 17)
    fig.text(0.01, y, textwrap.fill(text, width), ha="left", va="top", color=INK_2, fontsize=7.5)


def fits_grid(fits: dict[str, Any], path: Path) -> None:
    curves = {c["curve"]: c for c in fits["curves"]}
    fig, axes = plt.subplots(4, 6, figsize=(13.5, 8.6), sharex=True)
    dense = np.geomspace(1, 32, 120)
    for r, task in enumerate(TASKS):
        for k, key in enumerate(MODEL_ORDER):
            ax = axes[r, k]
            c = curves[f"{task}/{key}"]
            for law, st in LAW_STYLE.items():
                p = c["laws"][law]
                ax.plot(
                    dense,
                    p["single"] * capacity(dense, p["sigma"], p["kappa"]),
                    color=st["color"],
                    ls=st["ls"],
                    lw=1.4,
                    label=st["label"],
                )
            ax.scatter(
                c["agents"],
                c["speedup"],
                s=22,
                color=INK,
                zorder=5,
                edgecolor=SURFACE,
                linewidth=1.0,
                label="Published median",
            )
            ax.axhline(1.0, color=AXIS, lw=0.8, ls=(0, (2, 2)), zorder=0)
            _xaxis(ax)
            fitted = [
                v
                for law in LAW_STYLE
                for v in c["laws"][law]["single"]
                * capacity(dense, c["laws"][law]["sigma"], c["laws"][law]["kappa"])
            ]
            lo = min(min(c["speedup"]), min(fitted))
            hi = max(max(c["speedup"]), max(fitted))
            pad = max(0.08 * (hi - lo), 0.04 * hi)
            ax.set_ylim(min(lo - pad, 0.97), hi + pad)
            if r == 0:
                ax.set_title(c["model"], loc="left")
            if k == 0:
                ax.set_ylabel(f"{TASK_TITLES[task]}\nmedian speedup", color=INK)
            if r == 3:
                ax.set_xlabel("agents")
    handles, labels = axes[0, 0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="upper center", ncol=4, bbox_to_anchor=(0.5, 1.03))
    fig.suptitle(
        "Three laws fitted to Replit's 24 published curves",
        x=0.01,
        y=1.06,
        ha="left",
        color=INK,
        fontsize=12,
        fontweight="bold",
    )
    fig.tight_layout()
    _caption(
        fig,
        "Points: median speedup of the optimised code over the original, one run "
        "each (Replit Frontier, 'Throwing Headcount at the Problem', 2026-11-19). Lines: "
        "least squares on log speedup. Dashed grey: no speedup. Each panel has its own "
        "y scale.",
    )
    _save(fig, path)


def held_out(fits: dict[str, Any], path: Path) -> None:
    ho = fits["held_out"]
    rows = ho["curves"]
    methods = [
        ("amdahl", "Amdahl"),
        ("usl", "USL, per curve"),
        ("collision", "Collision law, joint"),
        ("carry_forward", "Carry S(16) forward"),
    ]
    colors = {"amdahl": SLOTS[0], "usl": SLOTS[1], "collision": SLOTS[2], "carry_forward": INK_2}
    markers = {"amdahl": "o", "usl": "s", "collision": "D", "carry_forward": "|"}
    fig, ax = plt.subplots(figsize=(7.2, 8.0))
    y = np.arange(len(rows))[::-1]
    offs = {"amdahl": 0.24, "usl": 0.08, "collision": -0.08, "carry_forward": -0.24}
    for key, label in methods:
        e = np.array([np.expm1(r["log_error"][key]) * 100 for r in rows])
        rmse = ho["summary"][key]["rmse_log"]
        ax.scatter(
            np.clip(e, -60, 100),
            y + offs[key],
            s=26 if key != "carry_forward" else 60,
            marker=markers[key],
            color=colors[key],
            edgecolor=SURFACE if key != "carry_forward" else None,
            linewidth=0.8 if key != "carry_forward" else 1.6,
            label=f"{label} (RMSE {rmse:.3f} in log units)",
            zorder=4,
        )
    ax.axvline(0, color=INK, lw=0.9)
    ax.set_yticks(y)
    titles = {c["curve"]: f"{TASK_TITLES[c['task']]}, {c['model']}" for c in fits["curves"]}
    ax.set_yticklabels([titles[r["curve"]] for r in rows])
    ax.set_xlabel(
        "error of the predicted median speedup at 32 agents, percent (clipped to -60..100)"
    )
    ax.set_xlim(-62, 102)
    ax.grid(axis="y", visible=False)
    for i in range(1, 4):
        ax.axhline(len(rows) - 6 * i - 0.5, color=GRID, lw=0.8)
    ax.legend(loc="upper center", bbox_to_anchor=(0.45, 1.09), ncol=2)
    ax.set_title("Fit on 1, 8 and 16 agents, predict 32", loc="left", fontsize=12, pad=46)
    _caption(
        fig,
        "Each law is fitted to the first three published points of a curve "
        "(the collision law to all 24 curves at once) and asked for the fourth. "
        "The grey bar is the naive guess that 32 agents do what 16 did.",
        y=0.0,
    )
    _save(fig, path)


def cost(fits: dict[str, Any], path: Path) -> None:
    rows = fits["cost"]
    fig, axes = plt.subplots(1, 4, figsize=(13.0, 3.6), sharey=True)
    names = {}
    for ax, task in zip(axes, TASKS, strict=True):
        for i, key in enumerate(MODEL_ORDER):
            pts = [r for r in rows if r["curve"] == f"{task}/{key}"]
            names[key] = pts[0]["model"]
            ax.plot(
                [r["agents"] for r in pts],
                [r["dollars_per_unit_gain"] or np.nan for r in pts],
                color=SLOTS[i],
                marker=MODEL_MARKERS[i],
                ms=4.5,
                lw=1.3,
                mec=SURFACE,
                mew=0.8,
                label=pts[0]["model"],
            )
        _xaxis(ax)
        ax.set_yscale("log")
        ax.set_title(TASK_TITLES[task], loc="left")
        ax.set_xlabel("agents")
    axes[0].set_ylabel("dollars per 1x of speedup gained")
    handles, labels = axes[0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="upper center", ncol=6, bbox_to_anchor=(0.5, 1.07))
    fig.suptitle(
        "Cost per unit of speedup gained, by team size",
        x=0.01,
        y=1.16,
        ha="left",
        fontsize=12,
        fontweight="bold",
        color=INK,
    )
    fig.tight_layout()
    _caption(
        fig,
        "Published dollar cost of each run divided by the speedup it gained over the "
        "original code (median speedup minus 1). Log scale. One run per point. A missing "
        "point is a run whose median speedup was 1 or less: nothing gained, no price.",
    )
    _save(fig, path)


def prediction(pred: dict[str, Any], path: Path, fits_curves: list[dict[str, Any]]) -> None:
    fig, ax = plt.subplots(figsize=(7.0, 4.2))
    stamp = ""
    if "curves" in pred:
        c = next(x for x in pred["curves"] if x["curve"] == "git/opus")
        n = [p["agents"] for p in c["regimes"]["file"]]
        spec = [
            ("file", "File-level ownership (fitted)", SLOTS[0], "-"),
            ("function_cautious", "Function-level, cautious", SLOTS[2], "-"),
            ("function_generous", "Function-level, generous", SLOTS[1], (0, (4, 2))),
        ]
        for key, label, color, ls in spec:
            r = c["regimes"][key]
            ax.plot(n, [p["speedup"] for p in r], color=color, ls=ls, marker="o", ms=4, label=label)
            ax.fill_between(
                n, [p["lo"] for p in r], [p["hi"] for p in r], color=color, alpha=0.12, lw=0
            )
        obs = c["observed"]
        ax.scatter(
            [o["agents"] for o in obs],
            [o["speedup"] for o in obs],
            color=INK,
            zorder=5,
            s=22,
            label="Published (Replit)",
        )
        title = (
            f"Git, {c['model']}: model prediction, R = c_function / c_file = {c['reduction_R']:.2f}"
        )
        if pred.get("synthetic"):
            stamp = "SYNTHETIC INPUT, for tests only. "
    else:
        rows = pred["conditional_on_assumed_R"]["curves"]["git/opus"]
        for i, r in enumerate(rows):
            ax.plot(
                [p["agents"] for p in r["points"]],
                [p["speedup"] for p in r["points"]],
                color=SLOTS[i],
                marker="o",
                ms=4,
                label=f"assumed R = {r['assumed_R']:.2f}",
            )
        obs = next(c for c in fits_curves if c["curve"] == "git/opus")
        ax.scatter(
            obs["agents"], obs["speedup"], color=INK, zorder=5, s=22, label="Published (Replit)"
        )
        title = "Git, Claude Opus 5.5: prediction conditional on an assumed R"
        stamp = (
            "CONDITIONAL: R = c_function / c_file is assumed, not measured; the replay "
            "measurement replaces it. Cautious reading: only the coherence term scales with R. "
        )
    _xaxis(ax)
    ax.set_xticks([1, 8, 16, 32])
    ax.set_xlabel("agents")
    ax.set_ylabel("median speedup")
    ax.legend(loc="upper left", bbox_to_anchor=(1.01, 1.0))
    ax.set_title(title, loc="left", fontsize=10.5)
    _caption(
        fig,
        stamp
        + "MODEL PREDICTION, not a measurement."
        + (
            " Bands: 95 percent parametric bootstrap over the fit and the measured "
            "overlaps. Cautious: contention unchanged. Generous: contention shrinks with R too."
            if "curves" in pred
            else ""
        ),
        y=0.0,
    )
    _save(fig, path)


def render_all(
    fits: dict[str, Any], pred: dict[str, Any], out: Path, fmt: str = "svg"
) -> list[Path]:
    """Draw every figure. ``fmt="png"`` is for looking at them while editing."""
    _style()
    paths = {
        f"fits.{fmt}": lambda p: fits_grid(fits, p),
        f"held_out.{fmt}": lambda p: held_out(fits, p),
        f"cost.{fmt}": lambda p: cost(fits, p),
        f"prediction.{fmt}": lambda p: prediction(pred, p, fits["curves"]),
    }
    written = []
    for name, draw in paths.items():
        draw(out / name)
        written.append(out / name)
    return written
