"""Draw the two comparison figures as plain SVG from the result files.

    python -m tasksurface.figures [--results DIR]

* ``overlap_heatmaps.svg``: pairwise Jaccard overlap of workload footprints,
  one panel per task (static, pre-registered run), with the runtime panels for
  Git and SQLGlot underneath.
* ``speedup_vs_surface.svg``: Replit's published 32-agent speedup against the
  measured effective workloads and against the headcount.
"""

from __future__ import annotations

import argparse
import json
import math
from html import escape
from pathlib import Path

from .run import REPO

TASKS = ["numpy", "sqlite", "sqlglot", "git"]
LABEL = {"numpy": "NumPy", "sqlite": "SQLite", "sqlglot": "SQLGlot", "git": "Git"}
INK, INK2, GRID, SURFACE = "#191919", "#666666", "#e4e4e4", "#ffffff"
ACCENT, HOLLOW = "#257de0", "#f47230"
FONT = "font-family='Inter, -apple-system, Segoe UI, Helvetica, Arial, sans-serif'"
# Sequential blue, light to dark (reference ramp steps 100 to 700).
RAMP = ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"]
J_LO = 0.5


def ramp(v: float) -> str:
    t = min(max((v - J_LO) / (1 - J_LO), 0.0), 1.0)
    return RAMP[min(int(t * len(RAMP)), len(RAMP) - 1)]


def text(x, y, s, size=12, fill=INK, anchor="start", weight=400, extra=""):
    return (f"<text x='{x:.1f}' y='{y:.1f}' font-size='{size}' fill='{fill}' text-anchor='{anchor}' "
            f"font-weight='{weight}' {FONT} {extra}>{escape(str(s))}</text>")


def heat_panel(x0, y0, size, names, J, title, sub):
    n = len(names)
    cell = size / n
    out = [text(x0, y0 - 24, title, 14, weight=600), text(x0, y0 - 8, sub, 11, INK2)]
    for i in range(n):
        for j in range(n):
            v = J[i][j]
            out.append(
                f"<rect x='{x0 + j * cell + 1:.1f}' y='{y0 + i * cell + 1:.1f}' width='{cell - 2:.1f}' "
                f"height='{cell - 2:.1f}' rx='2' fill='{ramp(v)}'><title>{escape(names[i])} and "
                f"{escape(names[j])}: Jaccard {v:.3f}</title></rect>")
    return "\n".join(out)


def heatmaps(results: Path, summary: dict) -> str:
    meas = json.loads((results / "prereg_run" / "measurements.json").read_text())
    by = {t["name"]: t for t in summary["tasks"]}
    size, gap, left, top = 170, 46, 24, 132
    W = left * 2 + 4 * size + 3 * gap + 40
    H = top + size + 96 + size + 110
    out = [f"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 {W} {H}' width='{W}' height='{H}' role='img' "
           f"aria-label='Pairwise overlap of workload footprints per task'>",
           f"<rect width='{W}' height='{H}' fill='{SURFACE}'/>",
           text(left, 30, "How much code each pair of workloads shares", 18, weight=650),
           text(left, 52, "Jaccard overlap of the functions each workload can reach on the editable surface. "
                          "Darker means more shared; the diagonal is 1.", 12, INK2),
           text(left, top - 54, "Static reach, pre-registered run", 13, ACCENT, weight=600)]
    for k, t in enumerate(TASKS):
        b = meas["tasks"][t]["variants"]["primary"]["full_reach"]
        out.append(heat_panel(left + k * (size + gap), top, size, b["workloads"], b["jaccard"], LABEL[t],
                              f"{len(b['workloads'])} workloads, about {b['n_eff']['jaccard']:.2f} independent"))
    y2 = top + size + 96
    out.append(text(left, y2 - 54, "What actually ran (runtime check, stand-in inputs)", 12, HOLLOW, weight=600))
    for k, t in enumerate(TASKS):
        x = left + k * (size + gap)
        dpath = results / f"dynamic_{t}.json"
        if dpath.exists():
            d = json.loads(dpath.read_text())["run"]["dynamic_overlap"]
            out.append(heat_panel(x, y2, size, d["workloads"], d["jaccard"], LABEL[t],
                                  f"{len(d['workloads'])} workloads, about {d['n_eff']['jaccard']:.2f} independent"))
        else:
            out.append(text(x, y2 - 24, LABEL[t], 14, weight=600))
            out.append(f"<rect x='{x + 1}' y='{y2 + 1}' width='{size - 2}' height='{size - 2}' rx='4' fill='none' "
                       f"stroke='{GRID}' stroke-dasharray='4 4'/>")
            out.append(text(x + size / 2, y2 + size / 2 + 4, "not measured", 12, INK2, "middle"))
    # Color key.
    ky = y2 + size + 40
    out.append(text(left, ky - 8, "Jaccard", 11, INK2))
    for i, c in enumerate(RAMP):
        out.append(f"<rect x='{left + 56 + i * 34}' y='{ky - 20}' width='32' height='14' rx='2' fill='{c}'/>")
    out.append(text(left + 56, ky + 10, f"{J_LO:.1f} or less", 10, INK2))
    out.append(text(left + 56 + len(RAMP) * 34 - 2, ky + 10, "1.0", 10, INK2, "end"))
    out.append(text(W - left, ky - 8, "Stand-in inputs: Git ran on this repository's history; SQLGlot on public "
                                      "BigQuery inputs and TPC-H.", 10, INK2, "end"))
    out.append(text(W - left, ky + 8, "Sources: replit/optimization-bench c119e10, upstream sources pinned by "
                                      "sha256 in prereg.json.", 10, INK2, "end"))
    out.append("</svg>")
    return "\n".join(out)


def scatter_panel(x0, y0, w, h, pts, xlab, xlo, xhi, xlog, ylo, yhi, title, xticks):
    def X(v):
        f = (math.log(v) - math.log(xlo)) / (math.log(xhi) - math.log(xlo)) if xlog else (v - xlo) / (xhi - xlo)
        return x0 + f * w

    def Y(v):
        return y0 + h - (math.log(v) - math.log(ylo)) / (math.log(yhi) - math.log(ylo)) * h

    out = [text(x0, y0 - 14, title, 14, weight=600)]
    for yt in (1, 2, 5, 10, 20):
        out.append(f"<line x1='{x0}' x2='{x0 + w}' y1='{Y(yt):.1f}' y2='{Y(yt):.1f}' stroke='{GRID}'/>")
        out.append(text(x0 - 8, Y(yt) + 4, f"{yt}x", 11, INK2, "end"))
    for xt in xticks:
        out.append(f"<line x1='{X(xt):.1f}' x2='{X(xt):.1f}' y1='{y0 + h}' y2='{y0 + h + 5}' stroke='{INK2}'/>")
        out.append(text(X(xt), y0 + h + 19, f"{xt:g}", 11, INK2, "middle"))
    out.append(f"<line x1='{x0}' x2='{x0 + w}' y1='{y0 + h}' y2='{y0 + h}' stroke='{INK2}'/>")
    out.append(text(x0 + w / 2, y0 + h + 40, xlab, 12, INK, "middle"))
    for p in pts:
        cx, cy = X(p["x"]), Y(p["y"])
        if p.get("runtime"):
            out.append(f"<circle cx='{cx:.1f}' cy='{cy:.1f}' r='5.5' fill='{SURFACE}' stroke='{HOLLOW}' "
                       f"stroke-width='2'><title>{escape(p['tip'])}</title></circle>")
        else:
            out.append(f"<circle cx='{cx:.1f}' cy='{cy:.1f}' r='6' fill='{ACCENT}' stroke='{SURFACE}' "
                       f"stroke-width='2'><title>{escape(p['tip'])}</title></circle>")
        if p.get("label"):
            dx, anchor = p.get("dx", 10), p.get("anchor", "start")
            out.append(text(cx + dx, cy + p.get("dy", 4), p["label"], 11, INK, anchor))
    return "\n".join(out)


def speedup(summary: dict) -> str:
    by = {t["name"]: t for t in summary["tasks"]}
    W, H = 920, 510
    pw, ph, top = 340, 280, 122
    out = [f"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 {W} {H}' width='{W}' height='{H}' role='img' "
           f"aria-label='Published 32-agent speedup against measured surface'>",
           f"<rect width='{W}' height='{H}' fill='{SURFACE}'/>",
           text(28, 30, "Published 32-agent speedup against the measured editable surface", 18, weight=650),
           text(28, 52, "Vertical: Replit's median speedup with 32 Claude Opus 5.5 agents (one run per point, log scale).",
                12, INK2),
           text(28, 70, "Pre-registered prediction: more independent workloads, more speedup. Timed workloads: NumPy 7, "
                        "SQLite 11, SQLGlot 4, Git 7.", 12, INK2),
           text(28, 88, "Filled: static reach (decides the verdict). Hollow: runtime check on stand-in inputs.", 12, INK2)]
    lab1 = {"numpy": dict(dx=12), "sqlite": dict(dx=0, dy=-12, anchor="middle"),
            "sqlglot": dict(dx=-6, dy=21), "git": dict(dx=-6, dy=21)}
    lab2 = {"numpy": dict(dx=-12, anchor="end"), "sqlite": dict(dx=0, dy=-12, anchor="middle"),
            "sqlglot": dict(dx=0, dy=21, anchor="middle"), "git": dict(dx=-6, dy=21)}
    pts1, pts2 = [], []
    for t in TASKS:
        r = by[t]
        y = r["published_speedup_32"]
        name2 = "Git, static and runtime" if t == "git" and r.get("dynamic", {}).get("headcount_50") == r["headcount_50"] else LABEL[t]
        pts1.append(dict(x=r["effective_workloads"], y=y, label=LABEL[t], **lab1[t],
                         tip=f"{LABEL[t]}: {r['effective_workloads']:.3f} effective of {r['workloads']}, speedup {y:.2f}x"))
        pts2.append(dict(x=r["headcount_50"], y=y, label=name2, **lab2[t],
                         tip=f"{LABEL[t]}: headcount {r['headcount_50']}, speedup {y:.2f}x"))
        if r.get("dynamic"):
            d = r["dynamic"]
            pts1.append(dict(x=d["n_eff_jaccard"], y=y, runtime=True, label=f"{LABEL[t]} runtime", dx=0, dy=-12,
                             anchor="middle", tip=f"{LABEL[t]} runtime: {d['n_eff_jaccard']:.3f} effective"))
            same = d["headcount_50"] == r["headcount_50"]
            pts2.append(dict(x=d["headcount_50"], y=y, runtime=True, label=None if same else f"{LABEL[t]} runtime",
                             dx=0, dy=-12, anchor="middle", tip=f"{LABEL[t]} runtime: headcount {d['headcount_50']}"))
    out.append(scatter_panel(80, top + 14, pw, ph, pts1, "Effective independent workloads (primary measure)",
                             0.98, 1.62, False, 0.75, 25, "Effective workloads", [1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6]))
    out.append(scatter_panel(520, top + 14, pw, ph, pts2, "Headcount at 50% collision risk (k = 3 functions per edit)",
                             2, 64, True, 0.75, 25, "Headcount", [2, 4, 8, 16, 32, 64]))
    out.append(text(28, H - 14, "Verdict by the pre-registered rule: fails. The headcount order matches, "
                                    "but it follows surface size.", 11, INK2))
    out.append("</svg>")
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--results", default=str(REPO / "results" / "tasksurface"))
    args = ap.parse_args(argv)
    results = Path(args.results)
    summary = json.loads((results / "summary.json").read_text())
    (results / "overlap_heatmaps.svg").write_text(heatmaps(results, summary) + "\n")
    (results / "speedup_vs_surface.svg").write_text(speedup(summary) + "\n")
    print("[tasksurface] wrote overlap_heatmaps.svg and speedup_vs_surface.svg")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
