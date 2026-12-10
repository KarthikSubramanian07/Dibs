"""Apply the pre-registered test and write ``results/tasksurface/summary.json``.

    python -m tasksurface.verdict [--results DIR]

Reads, all from ``--results`` (default ``results/tasksurface``):

* ``prereg.json``: the prediction and the verdict rules, fixed before the run;
* ``prereg_run/measurements.json``: the run made with the pre-registered code
  (this one decides the verdict);
* ``measurements.json``: the run after the correction described in the
  README (reported beside it, never instead of it);
* ``dynamic_git.json`` and ``dynamic_sqlglot.json`` when present.

and the published curves in ``model/data/frontier_headcount.csv`` plus the
fitted contention in ``results/model/fits.json``.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from pathlib import Path

from . import metrics as M
from .run import REPO

TASKS = ["numpy", "sqlite", "sqlglot", "git"]
K = "3"
CLAUDE = ("opus", "sonnet")


def published(repo: Path) -> dict[str, dict]:
    rows = list(csv.DictReader((repo / "model" / "data" / "frontier_headcount.csv").open()))
    out = {t: {} for t in TASKS}
    for r in rows:
        if r["task"] in out and r["agents"] == "32":
            out[r["task"]][r["model_key"]] = {"speedup_x": float(r["median_speedup_x"]),
                                              "ratio_vs_solo": float(r["speedup_ratio_vs_solo"])}
    fits = json.loads((repo / "results" / "model" / "fits.json").read_text())
    sig = {}
    for c in fits["curves"]:
        if c["task"] in out and c["model_key"] in CLAUDE:
            sig.setdefault(c["task"], []).append(c["laws"]["amdahl"]["sigma"])
    for t in TASKS:
        out[t]["claude_ratio_32_mean"] = sum(out[t][m]["ratio_vs_solo"] for m in CLAUDE) / len(CLAUDE)
        out[t]["claude_sigma_mean"] = sum(sig[t]) / len(sig[t])
    return out


def block(meas: dict, task: str, variant: str = "primary", reach: str = "full_reach") -> dict:
    return meas["tasks"][task]["variants"][variant][reach]


def headline(meas: dict, task: str, reach: str = "full_reach") -> dict:
    b = block(meas, task, reach=reach)
    return {
        "n_eff_jaccard": b["n_eff"]["jaccard"],
        "n_eff_spectral": b["n_eff"]["spectral"],
        "n_eff_union": b["n_eff"]["union"],
        "mean_pairwise_jaccard": b["mean_pairwise_jaccard"],
        "q_team_k3": b["q_team"][K],
        "q_diff_k3": b["q_diff"][K],
        "headcount_50": b["headcount_50"]["q_team"][K],
        "footprint_min": min(b["footprint_sizes"].values()),
        "footprint_max": max(b["footprint_sizes"].values()),
        "footprint_shared_by_all": b["intersection_size"],
        "footprint_union": b["union_size"],
    }


def rounded_order(values: dict[str, float], nd: int = 3) -> tuple[list[str], list[list[str]]]:
    order = M.order_of(values)
    ties, seen = [], set()
    for a in order:
        group = [b for b in order if round(values[b], nd) == round(values[a], nd)]
        if len(group) > 1 and a not in seen:
            ties.append(group)
            seen.update(group)
    return order, ties


def decide(order: list[str], ties: list[list[str]], predicted: list[str]) -> str:
    tied = {t for g in ties for t in g}
    if order == predicted and not tied:
        return "holds"
    first_ok = order[0] == predicted[0] and predicted[0] not in tied
    last_ok = order[-1] == predicted[-1] and predicted[-1] not in tied
    return "partial" if first_ok and last_ok else "fails"


def correlations(x: dict[str, float], pub: dict) -> dict:
    xs = [x[t] for t in TASKS]
    a = [pub[t]["claude_ratio_32_mean"] for t in TASKS]
    b = [1 - pub[t]["claude_sigma_mean"] for t in TASKS]
    return {
        "spearman_vs_claude_speedup_ratio_32": round(M.spearman(xs, a), 3),
        "kendall_vs_claude_speedup_ratio_32": round(M.kendall_tau(xs, a), 3),
        "spearman_vs_one_minus_sigma": round(M.spearman(xs, b), 3),
        "kendall_vs_one_minus_sigma": round(M.kendall_tau(xs, b), 3),
    }


def dynamic_summary(path: Path) -> dict | None:
    if not path.exists():
        return None
    d = json.loads(path.read_text())
    o = d["run"]["dynamic_overlap"]
    per = d["run"]["per_workload"]
    return {
        "method": d["method"],
        "inputs": {k: v for k, v in d["inputs"].items() if k != "per_family"},
        "n_eff_jaccard": o["n_eff"]["jaccard"],
        "n_eff_spectral": o["n_eff"]["spectral"],
        "n_eff_union": o["n_eff"]["union"],
        "q_team_k3": o["q_team"][K],
        "headcount_50": o["headcount_50"]["q_team"][K],
        "footprint_sizes": o["footprint_sizes"],
        "recall_of_static": {w: r["recall"] for w, r in per.items()},
        "precision_of_static": {w: r["precision"] for w, r in per.items()},
    }


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def build(results: Path, repo: Path = REPO) -> dict:
    prereg = json.loads((results / "prereg.json").read_text())
    as_reg = json.loads((results / "prereg_run" / "measurements.json").read_text())
    corrected_path = results / "measurements.json"
    corrected = json.loads(corrected_path.read_text()) if corrected_path.exists() else None
    pub = published(repo)
    predicted = prereg["prediction"]["order_by_effective_independent_workloads"]
    predicted_h = prereg["prediction"]["order_by_headcount"]

    h = {t: headline(as_reg, t) for t in TASKS}
    near = {t: headline(as_reg, t, "near_reach_depth3") for t in TASKS}
    neff = {t: h[t]["n_eff_jaccard"] for t in TASKS}
    order, ties = rounded_order(neff)
    verdict = decide(order, ties, predicted)

    orders = {
        "n_eff_jaccard": order,
        "n_eff_spectral": M.order_of({t: h[t]["n_eff_spectral"] for t in TASKS}),
        "n_eff_union": M.order_of({t: h[t]["n_eff_union"] for t in TASKS}),
        "headcount_50": M.order_of({t: h[t]["headcount_50"] for t in TASKS}),
        "n_eff_jaccard_depth3": M.order_of({t: near[t]["n_eff_jaccard"] for t in TASKS}),
    }
    corr = {
        "n_eff_jaccard": correlations(neff, pub),
        "headcount_50": correlations({t: h[t]["headcount_50"] for t in TASKS}, pub),
        "surface_functions": correlations({t: as_reg["tasks"][t]["surface_functions"] for t in TASKS}, pub),
    }

    dyn = {t: dynamic_summary(results / f"dynamic_{t}.json") for t in ("git", "sqlglot")}
    tasks = []
    for t in TASKS:
        m = as_reg["tasks"][t]
        row = {
            "name": t,
            "bench_task": m["bench_task"],
            "surface_functions": m["surface_functions"],
            "workloads": block(as_reg, t)["workloads"].__len__(),
            "effective_workloads": h[t]["n_eff_jaccard"],
            "q": h[t]["q_team_k3"],
            "headcount_50": h[t]["headcount_50"],
            "published_speedup_32": pub[t]["opus"]["speedup_x"],
            "published_speedup_32_model": "Claude Opus 5.5, median over the task's workloads, one run",
            "published_speedup_32_sonnet": pub[t]["sonnet"]["speedup_x"],
            "claude_speedup_ratio_32_mean": round(pub[t]["claude_ratio_32_mean"], 4),
            "claude_amdahl_sigma_mean": round(pub[t]["claude_sigma_mean"], 4),
            "static_full_reach": h[t],
            "static_depth3": near[t],
        }
        if corrected:
            c = corrected["tasks"][t]
            row["after_correction"] = {"surface_functions": c["surface_functions"], **headline(corrected, t),
                                       "dropped_parse_error_units": c["index"].get("dropped_reserved_word_units", 0)}
        if dyn.get(t):
            row["dynamic"] = dyn[t]
        tasks.append(row)

    by = {r["name"]: r for r in tasks}
    one_line = (
        f"Replit gave 32 agents seven jobs on Git; by the code's own wiring it was about "
        f"{by['git']['effective_workloads']:.1f} jobs, and NumPy's seven jobs were about "
        f"{by['numpy']['effective_workloads']:.1f} by the same count, so how the code is wired does not explain "
        f"why NumPy sped up {by['numpy']['published_speedup_32']:.1f}x and Git only "
        f"{by['git']['published_speedup_32']:.2f}x."
    )
    words = (
        "The pre-registered test fails. The prediction was that the task where agents sped up most (NumPy) "
        "would have the most independent workloads and Git the fewest. Measured on the code, the two ends are "
        "swapped: Git comes first and NumPy last (Spearman -0.8 against the speedups). Git's seven workloads are "
        "about 1.2 independent jobs, and every other task's workloads share almost all of their reachable code "
        "(1.00 to 1.06 jobs). The headcount ordering does match the "
        "prediction, but only because the bigger code bases give each agent more functions to spread edits over; "
        "that is a size effect, not workload independence. A runtime check confirms the static picture for Git and "
        "shows it overstates sharing for SQLGlot (1.59 jobs at runtime against 1.04 statically), so the static "
        "measure is too coarse for large code bases; it does not rescue the prediction for the order it was "
        "registered on."
    )
    return {
        "schema": "dibs-tasksurface/summary/v1",
        "verdict": verdict,
        "one_line": one_line,
        "verdict_in_words": words,
        "hypothesis": prereg["hypothesis"],
        "prediction": {"order_by_effective_independent_workloads": predicted, "order_by_headcount": predicted_h,
                       "recorded_at": prereg["recorded_at"], "commit": "e95f93f"},
        "decided_by": "prereg_run/measurements.json (pre-registered code, hashes in prereg.json)",
        "observed_orders": orders,
        "ties_at_3_decimals": ties,
        "secondary": {
            "headcount_order_matches_prediction": orders["headcount_50"] == predicted_h,
            "headcount_tracks_surface_size": orders["headcount_50"] == M.order_of(
                {t: as_reg["tasks"][t]["surface_functions"] for t in TASKS}),
            "depth3_n_eff_order": orders["n_eff_jaccard_depth3"],
            "n_eff_definitions_agree": len({tuple(orders[k]) for k in ("n_eff_jaccard", "n_eff_spectral", "n_eff_union")}) == 1,
        },
        "rank_correlations": corr,
        "chance": prereg["test"]["chance"],
        "tasks": tasks,
        "correction_after_run": {
            "what": "tree-sitter-c recovers from C++ syntax in NumPy's vendored SIMD headers by reporting units named "
                    "after reserved words (if, return, decltype, ...); they became hubs. The correction drops C-family "
                    "units with reserved-word or empty names (commit 95a7434). Second, the depth-limited reach of the "
                    "pre-registered code kept the first depth it found, which depends on set iteration order; it now "
                    "uses the shortest depth (commit 58ec563). Only the depth-3 secondary moves; full reach is unchanged. "
                    "reproduce.sh runs the pre-registered code with PYTHONHASHSEED=0 so its depth-3 numbers repeat.",
            "commits": ["95a7434", "58ec563"],
            "dropped_units": {t: by[t].get("after_correction", {}).get("dropped_parse_error_units", 0) for t in TASKS},
            "verdict_after_correction": decide(*rounded_order({t: by[t]["after_correction"]["n_eff_jaccard"] for t in TASKS}),
                                               predicted) if corrected else None,
            "label": "post hoc; reported beside the pre-registered run, never instead of it",
        },
        "dynamic_validation": {
            "planned_in": "prereg.json validation_plan",
            "changes_verdict": False,
            "git": dyn["git"],
            "sqlglot": dyn["sqlglot"],
            "not_done": "NumPy and SQLite: no runtime check (a coverage build of either was outside the time and "
                        "machine budget); their static numbers are the least trustworthy, see the SQLGlot result.",
        },
        "assumptions": [
            "Workloads are the pinned task's separately timed units (NumPy 7, SQLite 11, SQLGlot 4, Git 7); the "
            "article's 13 NumPy and 12 SQLite workloads cannot be read from the pinned code.",
            "Each agent's edit touches k = 3 functions drawn uniformly from the footprint of the workload it works on; "
            "k = 1 and k = 10 are in measurements.json.",
            "Agents pick workloads uniformly at random (q_team averages over all W x W pairs, including same-workload pairs).",
            "Headcount at 50% is the largest team whose chance of at least one pair colliding stays at or under one half "
            "(the closed form of model/dibs_model/capacity.py).",
            "Footprints come from a name-based static reference graph over the editable files; it over-approximates "
            "(see dynamic_validation).",
            "published_speedup_32 is Claude Opus 5.5 at 32 agents from Replit's published chart data; the prediction "
            "used the mean of the Opus and Sonnet speedup ratios and fitted sigmas.",
        ],
        "inputs_sha256": {
            "prereg.json": sha(results / "prereg.json"),
            "prereg_run/measurements.json": sha(results / "prereg_run" / "measurements.json"),
            **({"measurements.json": sha(corrected_path)} if corrected else {}),
            "model/data/frontier_headcount.csv": sha(repo / "model" / "data" / "frontier_headcount.csv"),
        },
        "reproduce": "experiments/tasksurface/reproduce.sh",
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--results", default=str(REPO / "results" / "tasksurface"))
    args = ap.parse_args(argv)
    results = Path(args.results)
    s = build(results)
    (results / "summary.json").write_text(json.dumps(s, indent=1) + "\n")
    print(f"[tasksurface] verdict: {s['verdict']}; n_eff order {s['observed_orders']['n_eff_jaccard']}; "
          f"predicted {s['prediction']['order_by_effective_independent_workloads']}")
    print(s["one_line"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
