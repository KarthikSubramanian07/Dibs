"""Compare what the cells measured with what results/model/prereg.json
predicted before any cell ran, and write results/collide/vs_prereg.json.

Every check below is a fixed rule written from the prediction's own
"direction" and "counts_against" text. A check is "held", "failed", or
"untestable" (the cells it needs did not run). A prediction's verdict:

- failed: a counts_against rule fired, or a direction check failed at
  every N where it could be tested;
- held: every direction check that could be tested held, and no
  counts_against rule fired, with data at both N;
- inconclusive: anything else, including a prediction whose checks need
  N=8 when only N=4 ran.

Sizes (the numeric ranges) are reported next to the observation but never
decide a verdict: prereg.json itself says a single cell cannot refute a
size. Cells from dry runs are ignored. When an (arm, N) has several seeds,
the mean is used and the count is shown.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from statistics import mean

from collide.cell import REPO

ARMS = ("none", "claims", "gate", "both")


class Cells:
    def __init__(self, rows: list[dict]):
        self.rows = [r for r in rows if not r.get("simulated") and not r.get("aborted")]
        self.aborted = [r["run_id"] for r in rows if r.get("aborted") and not r.get("simulated")]

    def get(self, arm: str, n: int) -> list[dict]:
        return [r for r in self.rows if r["arm"] == arm and r["agents"] == n]

    def value(self, arm: str, n: int, fn) -> float | None:
        vals = [fn(r) for r in self.get(arm, n)]
        vals = [v for v in vals if v is not None]
        return round(mean(vals), 4) if vals else None

    def seeds(self, arm: str, n: int) -> int:
        return len(self.get(arm, n))


def conflicts(r):
    return r["conflicts"]


def merge_conflict_rejections(r):
    return (r.get("rejected_by_reason") or {}).get("merge_conflict", 0)


def rejections(r):
    return r["rejected_landings"]


def broken(r):
    return r.get("trunk_broken", 0)


def wasted_share(r):
    return r.get("wasted_share")


def blocked(r):
    return r.get("blocked_ms_total", 0)


def speedup(r):
    return r.get("speedup")


def table(cells: Cells, fn) -> dict:
    out = {}
    for arm in ARMS:
        for n in (4, 8):
            v = cells.value(arm, n, fn)
            if v is not None:
                out[f"{arm} N={n}"] = {"value": v, "cells": cells.seeds(arm, n)}
    return out


def check(claim: str, needs: list, test) -> dict:
    if any(v is None for v in needs):
        return {"claim": claim, "result": "untestable", "detail": "a cell it needs did not run"}
    ok, detail = test(*needs)
    return {"claim": claim, "result": "held" if ok else "failed", "detail": detail}


def verdict(direction: list[dict], against: list[dict], both_n: bool) -> str:
    if any(c["result"] == "failed" for c in against):
        return "failed"
    tested = [c for c in direction if c["result"] != "untestable"]
    if tested and all(c["result"] == "failed" for c in tested) and both_n:
        return "failed"
    if both_n and tested and all(c["result"] == "held" for c in tested) and len(tested) == len(direction):
        return "held"
    return "inconclusive"


def compare(prereg: dict, rows: list[dict]) -> dict:
    c = Cells(rows)
    v = c.value
    both_n = bool(c.get("none", 4) or c.get("claims", 4)) and bool(c.get("none", 8) or c.get("claims", 8))
    preds = {p["metric"]: p for p in prereg["predictions"]}
    results = []

    # conflicts
    p = preds["conflicts"]
    direction = [
        check("claims and both have fewer conflicts than none and gate at N=8",
              [v("claims", 8, conflicts), v("both", 8, conflicts), v("none", 8, conflicts), v("gate", 8, conflicts)],
              lambda cl, bo, no, ga: (max(cl, bo) < min(no, ga), f"claims {cl}, both {bo}, none {no}, gate {ga}")),
        check("conflicts in none rise faster than N from 4 to 8 (more than double)",
              [v("none", 4, conflicts), v("none", 8, conflicts)],
              lambda a, b: (b > 2 * a, f"none N=4 {a}, N=8 {b}")),
    ]
    against = [
        check("claims or both at N=8 with as many conflicts as none at N=8",
              [v("claims", 8, conflicts), v("both", 8, conflicts), v("none", 8, conflicts)],
              lambda cl, bo, no: (not (cl >= no or bo >= no), f"claims {cl}, both {bo}, none {no}")),
        check("none at N=8 with no conflicts at all",
              [v("none", 8, conflicts)], lambda no: (no > 0, f"none N=8 {no}")),
    ]
    results.append(entry(p, table(c, conflicts), direction, against, both_n))

    # rejected landings
    p = preds["rejected landings"]
    direction = [
        check("both <= gate in merge_conflict rejections at N=4",
              [v("both", 4, merge_conflict_rejections), v("gate", 4, merge_conflict_rejections)],
              lambda b, g: (b <= g, f"both {b}, gate {g}")),
        check("both <= gate in merge_conflict rejections at N=8",
              [v("both", 8, merge_conflict_rejections), v("gate", 8, merge_conflict_rejections)],
              lambda b, g: (b <= g, f"both {b}, gate {g}")),
        check("rejections grow with N in gate",
              [v("gate", 4, rejections), v("gate", 8, rejections)], lambda a, b: (b > a, f"N=4 {a}, N=8 {b}")),
        check("rejections grow with N in both",
              [v("both", 4, rejections), v("both", 8, rejections)], lambda a, b: (b > a, f"N=4 {a}, N=8 {b}")),
    ]
    against = [
        check("both with more merge_conflict rejections than gate at N=8",
              [v("both", 8, merge_conflict_rejections), v("gate", 8, merge_conflict_rejections)],
              lambda b, g: (not b > g, f"both {b}, gate {g}")),
    ]
    obs = {"all reasons": table(c, rejections), "merge_conflict": table(c, merge_conflict_rejections),
           "by reason per cell": {r["run_id"]: r.get("rejected_by_reason") for r in c.rows if r["arm"] in ("gate", "both")}}
    results.append(entry(p, obs, direction, against, both_n))

    # trunk broken
    p = preds["trunk broken"]
    gate_cells = [r for r in c.rows if r["arm"] in ("gate", "both")]
    direction = [
        check("at least one broken trunk in none at N=8 (predicted likely, not certain)",
              [v("none", 8, broken)], lambda x: (x >= 1, f"none N=8 {x}")),
    ]
    against = [
        check("no broken trunk in gate or both (a broken one is a bug)",
              [len(gate_cells) or None],
              lambda _: (all(broken(r) == 0 for r in gate_cells),
                         ", ".join(f"{r['run_id']} {broken(r)}" for r in gate_cells))),
    ]
    results.append(entry(p, table(c, broken), direction, against, both_n))

    # wasted spend
    p = preds["wasted spend"]
    direction = [
        check(f"wasted share higher at N=8 than at N=4 in {arm}",
              [v(arm, 4, wasted_share), v(arm, 8, wasted_share)], lambda a, b: (b > a, f"N=4 {a}, N=8 {b}"))
        for arm in ARMS
    ] + [
        check("claims lower than none at N=8", [v("claims", 8, wasted_share), v("none", 8, wasted_share)],
              lambda a, b: (a < b, f"claims {a}, none {b}")),
        check("both lowest of the four at N=8", [v(a, 8, wasted_share) for a in ARMS],
              lambda no, cl, ga, bo: (bo <= min(no, cl, ga), f"none {no}, claims {cl}, gate {ga}, both {bo}")),
    ]
    against = [
        check(f"a lower wasted share at N=8 than at N=4 in {arm}",
              [v(arm, 4, wasted_share), v(arm, 8, wasted_share)], lambda a, b: (not b < a, f"N=4 {a}, N=8 {b}"))
        for arm in ("none", "gate")
    ]
    results.append(entry(p, table(c, wasted_share), direction, against, both_n))

    # blocked time
    p = preds["blocked time"]
    direction = [
        check(f"blocked time is zero in {arm}", [v(arm, n, blocked) for n in (4, 8) if c.get(arm, n)] or [None],
              lambda *xs: (all(x == 0 for x in xs), ", ".join(str(x) for x in xs)))
        for arm in ("none", "gate")
    ] + [
        check(f"blocked time positive in {arm} at both N", [v(arm, 4, blocked), v(arm, 8, blocked)],
              lambda a, b: (a > 0 and b > 0, f"N=4 {a} ms, N=8 {b} ms"))
        for arm in ("claims", "both")
    ] + [
        check(f"blocked time grows faster than N in {arm} (N=8 more than twice N=4)",
              [v(arm, 4, blocked), v(arm, 8, blocked)], lambda a, b: (b > 2 * a, f"N=4 {a} ms, N=8 {b} ms"))
        for arm in ("claims", "both")
    ]
    against = [
        check("total blocked time at N=8 less than twice that at N=4 in both claims and both",
              [v("claims", 4, blocked), v("claims", 8, blocked), v("both", 4, blocked), v("both", 8, blocked)],
              lambda c4, c8, b4, b8: (not (c8 < 2 * c4 and b8 < 2 * b4), f"claims {c4} to {c8} ms, both {b4} to {b8} ms")),
    ]
    results.append(entry(p, table(c, blocked), direction, against, both_n))

    # final trunk speedup
    p = preds["final trunk speedup"]

    def clearly_faster(arm):
        a, b = c.get(arm, 4), c.get(arm, 8)
        if not a or not b or any(r.get("speedup_ci95") is None for r in a + b):
            return None
        lo8 = min(r["speedup_ci95"][0] for r in b)
        hi4 = max(r["speedup_ci95"][1] for r in a)
        return lo8 > hi4

    direction = [
        check(f"N=8 not clearly faster than N=4 in {arm} (the N=8 interval does not clear the N=4 interval)",
              [clearly_faster(arm)], lambda f: (not f, "clearly faster" if f else "not clearly faster"))
        for arm in ARMS
    ]
    against = [
        check("N=8 clearly faster than N=4 in claims or both but not in none",
              [clearly_faster("claims"), clearly_faster("both"), clearly_faster("none")],
              lambda cl, bo, no: (not ((cl or bo) and not no), f"claims {cl}, both {bo}, none {no}")),
    ]
    obs = {"speedup": table(c, speedup),
           "per cell": {r["run_id"]: {"speedup": r.get("speedup"), "ci95": r.get("speedup_ci95"),
                                      "noise_floor": r.get("noise_floor"), "verdict": r.get("bench_verdict")}
                        for r in c.rows}}
    results.append(entry(p, obs, direction, against, both_n))

    return {
        "schema": "dibs-collide/vs-prereg/v1",
        "prereg": "results/model/prereg.json",
        "prereg_recorded_at": prereg.get("recorded_at"),
        "rules": __doc__.strip(),
        "cells_used": [r["run_id"] for r in c.rows],
        "cells_aborted_and_left_out": c.aborted,
        "team_sizes_run": sorted({r["agents"] for r in c.rows}),
        "predictions": results,
        "summary": {k: sum(1 for r in results if r["verdict"] == k) for k in ("held", "failed", "inconclusive")},
    }


def entry(p: dict, observation, direction: list[dict], against: list[dict], both_n: bool) -> dict:
    return {
        "metric": p["metric"],
        "prediction": p["prediction"],
        "direction": p["direction"],
        "counts_against": p["counts_against"],
        "observation": observation,
        "direction_checks": direction,
        "counts_against_checks": [dict(ch, result={"held": "not triggered", "failed": "TRIGGERED"}.get(ch["result"], ch["result"]))
                                  for ch in against],
        "verdict": verdict(direction, against, both_n),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="collide-vs-prereg", description=__doc__)
    ap.add_argument("--prereg", type=Path, default=REPO / "results" / "model" / "prereg.json")
    ap.add_argument("--cells", type=Path, default=REPO / "results" / "collide" / "summary.json")
    ap.add_argument("--out", type=Path, default=REPO / "results" / "collide" / "vs_prereg.json")
    args = ap.parse_args(argv)
    doc = compare(json.loads(args.prereg.read_text()), json.loads(args.cells.read_text())["cells"])
    args.out.write_text(json.dumps(doc, indent=2) + "\n")
    print(json.dumps(doc["summary"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
