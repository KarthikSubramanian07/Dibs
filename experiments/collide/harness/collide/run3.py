"""Aggregate run 3 of the collide experiment and score it against
results/collide/prereg_run3.json.

Run 3 is run 2 at a larger team: the same task, arms, harness and binaries,
at one team size N (16, or the fallback size the pre-registration names).
Reads results/collide/run3/cells/*/row.json and writes summary.json and
vs_prereg.json beside them, with the rules written before any cell ran.

Run with: uv run --no-project python -m collide.run3
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from collide.cell import REPO
from collide.run2 import ARMS, PAIRS, Table, compare, fired, mean_of, one_build

# Only cells run with this harness count (results/collide/prereg_run3_amendment1.json).
HARNESS_VERSION = 4


def evaluate(t: Table, n: int, ref: dict) -> list[dict]:
    """ref: run 2's means at N=8, written into the pre-registration."""
    out = []

    def pred(pid, direction, against):
        if any(d["result"] == "untestable" for d in direction):
            verdict = "inconclusive"
        elif any(c["result"] == "fired" for c in against):
            verdict = "failed"
        elif all(d["result"] == "held" for d in direction):
            verdict = "held"
        elif all(d["result"] == "failed" for d in direction):
            verdict = "failed"
        else:
            verdict = "mixed"
        out.append({"id": pid, "direction_checks": direction, "counts_against_checks": against, "verdict": verdict})

    def level(claim, metric, arm, test):
        s = t.stat(metric, arm, n)
        return {"claim": claim, "result": "untestable" if not s else ("held" if test(s) else "failed"), "value": s}

    def level_against(claim, metric, arm, test):
        s = t.stat(metric, arm, n)
        return {"claim": claim, "result": "untestable" if not s else ("fired" if test(s) else "did_not_fire")}

    pred("Q1", [compare(t, "collision_failures", a, b, n, "<") for a, b in PAIRS],
         [fired(t, f"{a} >= {b} while {b} averages at least 1",
                lambda a=a, b=b: mean_of(t, "collision_failures", b, n) >= 1
                and mean_of(t, "collision_failures", a, n) >= mean_of(t, "collision_failures", b, n)) for a, b in PAIRS])
    pred("Q2", [compare(t, "wasted_share", a, b, n, "<=") for a, b in PAIRS],
         [fired(t, f"{a} > {b} + 0.05",
                lambda a=a, b=b: mean_of(t, "wasted_share", a, n) > mean_of(t, "wasted_share", b, n) + 0.05) for a, b in PAIRS])
    pred("Q3", [compare(t, "usd_per_landed_change", a, b, n, "<=") for a, b in PAIRS],
         [fired(t, f"{a} more than 20% above {b}",
                lambda a=a, b=b: mean_of(t, "usd_per_landed_change", a, n) > 1.2 * mean_of(t, "usd_per_landed_change", b, n))
          for a, b in PAIRS])
    pred("Q4", [compare(t, "landed_changes", a, b, n, ">=") for a, b in PAIRS],
         [fired(t, f"{a} more than 20% below {b}",
                lambda a=a, b=b: mean_of(t, "landed_changes", a, n) < 0.8 * mean_of(t, "landed_changes", b, n)) for a, b in PAIRS])
    d = [level(f"trunk_broken is 0 in {arm}", "trunk_broken", arm, lambda s: s["max"] == 0) for arm in ("gate", "both")]
    pred("Q5", d, [{"claim": "any trunk_broken in gate or both",
                    "result": "fired" if any(x["result"] == "failed" for x in d) else "did_not_fire"}])
    pred("Q6", [level(f"{arm} blocked_share at most 0.30", "blocked_share", arm, lambda s: s["mean"] <= 0.30) for arm in ("claims", "both")],
         [level_against(f"{arm} above 0.45", "blocked_share", arm, lambda s: s["mean"] > 0.45) for arm in ("claims", "both")])
    floor = ref["none_wasted_share_n8"]
    pred("Q7", [level(f"none wasted_share at least {floor} (run 2's mean at N=8)", "wasted_share", "none", lambda s: s["mean"] >= floor)],
         [level_against(f"none below {round(floor - 0.05, 4)}", "wasted_share", "none", lambda s: s["mean"] < floor - 0.05)])
    pred("Q8", [level("both wasted_share at most 0.35", "wasted_share", "both", lambda s: s["mean"] <= 0.35)],
         [fired(t, "both > none - 0.10",
                lambda: mean_of(t, "wasted_share", "both", n) > mean_of(t, "wasted_share", "none", n) - 0.10)])
    return out


def verdict(t: Table, n: int, preds: list[dict]) -> tuple[str, str]:
    by = {p["id"]: p for p in preds}
    short = [f"{arm} ({len(t.cells(arm, n))} cells)" for arm in ARMS if len(t.cells(arm, n)) < 2]
    against = lambda pid: any(c["result"] == "fired" for c in by[pid]["counts_against_checks"])  # noqa: E731
    if short:
        v = "inconclusive"
    elif against("Q2") or against("Q3"):
        v = "not_supported"
    else:
        ok = all(c["result"] == "held" for pid in ("Q2", "Q3") for c in by[pid]["direction_checks"])
        v = "supported" if ok and not any(against(p) for p in ("Q1", "Q4")) else "mixed"

    def m(metric, arm, fmt):
        st = t.stat(metric, arm, n)
        if not st:
            return f"{arm} n/a"
        return f"{arm} {fmt(st['mean'])}" if st["n"] == 1 else f"{arm} {fmt(st['mean'])} ({fmt(st['min'])} to {fmt(st['max'])})"
    pct = lambda x: f"{x:.0%}"  # noqa: E731
    counts = sorted({len(t.cells(arm, n)) for arm in ARMS})
    line = (("Too few usable cells to judge yet (" + ", ".join(short) + "). ") if short else "") + (
        f"Run 3, N={n}, {'/'.join(map(str, counts))} cells per arm, mean (range over seeds): "
        f"wasted share {', '.join(m('wasted_share', a, pct) for a in ARMS)}; "
        f"spend per landed change {', '.join(m('usd_per_landed_change', a, lambda x: f'${x:.2f}') for a in ARMS)}; "
        f"landed changes {', '.join(m('landed_changes', a, lambda x: f'{x:g}') for a in ARMS)}; "
        f"blocked share of agent time {', '.join(m('blocked_share', a, lambda x: f'{x:.1%}') for a in ARMS)}; "
        f"pre-registered verdict: {v.replace('_', ' ')}.")
    return v, line


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="collide-run3", description=__doc__)
    ap.add_argument("--dir", type=Path, default=REPO / "results" / "collide" / "run3")
    ap.add_argument("--prereg", type=Path, default=REPO / "results" / "collide" / "prereg_run3.json")
    args = ap.parse_args(argv)
    prereg = json.loads(args.prereg.read_text())
    rows = [json.loads(p.read_text()) for p in sorted((args.dir / "cells").glob("*/row.json"))]
    t = Table(rows, HARNESS_VERSION)
    # The team size scored is the largest one with usable cells among the sizes the plan allows.
    allowed = [prereg["design"]["team_size"], *prereg["design"]["fallback_team_sizes"]]
    ran = [n for n in allowed if n in t.ns]
    n = ran[0] if ran else allowed[0]
    preds = evaluate(t, n, prereg["reference_from_run_2"])
    v, line = verdict(t, n, preds)
    text = {p["id"]: p for p in prereg["predictions"]}
    for p in preds:
        p.update({k: text[p["id"]][k] for k in ("metric", "direction", "counts_against")})
    builds = one_build(t.rows)
    if len(builds) > 1:
        v, line = "invalid", f"The usable cells come from {len(builds)} different builds; run 3 needs one. " + line
    summary = {
        "schema": "dibs-collide/run3-summary/v1", "verdict": v, "one_line": line, "team_size_scored": n, "build": builds,
        "verdict_rule": prereg["verdict_rule"], "prereg": "results/collide/prereg_run3.json",
        "prereg_recorded_at": prereg["recorded_at"],
        "amendments": ["results/collide/prereg_run3_amendment1.json"], "harness_version": HARNESS_VERSION, "team_sizes_run": t.ns,
        "cells_used": [r["run_id"] for r in t.rows], "cells_left_out": t.left_out,
        "by_arm_and_n": {f"{arm} N={k}": t.block(arm, k) for k in t.ns for arm in ARMS},
        "metric_definitions": prereg["metrics"], "cells": rows,
    }
    vs = {"schema": "dibs-collide/vs-prereg/v3", "prereg": "results/collide/prereg_run3.json",
          "prereg_recorded_at": prereg["recorded_at"], "verdict": v, "one_line": line, "predictions": preds}
    args.dir.mkdir(parents=True, exist_ok=True)
    (args.dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    (args.dir / "vs_prereg.json").write_text(json.dumps(vs, indent=2) + "\n")
    print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
