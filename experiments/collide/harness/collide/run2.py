"""Aggregate run 2 of the collide experiment and score it against
results/collide/prereg_run2.json.

Reads the cell rows that `collide-export --dest results/collide/run2` wrote
(results/collide/run2/cells/*/row.json) and writes:

- results/collide/run2/summary.json: one block per (arm, N) with the mean,
  standard deviation, minimum and maximum over seeds of each metric, the
  cells, and a top-level `verdict` and `one_line`;
- results/collide/run2/vs_prereg.json: every prediction's direction and
  counts_against checks, computed with the rules written in the
  pre-registration before any cell ran.

Run with: uv run --no-project python -m collide.run2
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from statistics import mean, stdev

from collide.cell import REPO

ARMS = ("none", "claims", "gate", "both")
PAIRS = (("claims", "none"), ("both", "gate"))


def collision_failures(r: dict) -> float:
    f = r.get("failed_by_reason") or {}
    return f.get("merge_conflict", 0) + f.get("stale", 0)


def blocked_share(r: dict) -> float:
    return (r.get("blocked_ms_total") or 0) / (r["agents"] * r["budget_s"] * 1000)


METRICS = {
    "landed_changes": lambda r: r.get("landed_changes"),
    "landings_per_agent": lambda r: r.get("landings_per_agent"),
    "failed_attempts": lambda r: r.get("failed_attempts"),
    "collision_failures": collision_failures,
    "merge_conflicts": lambda r: (r.get("failed_by_reason") or {}).get("merge_conflict", 0),
    "stale_rejections": lambda r: (r.get("failed_by_reason") or {}).get("stale", 0),
    "check_failures": lambda r: (r.get("failed_by_reason") or {}).get("check_failed", 0),
    "trunk_broken": lambda r: r.get("trunk_broken", 0),
    "usd_spent": lambda r: (r.get("micro_usd_spent") or 0) / 1e6,
    "usd_wasted": lambda r: (r.get("micro_usd_wasted") or 0) / 1e6,
    "wasted_share": lambda r: r.get("wasted_share"),
    "usd_per_landed_change": lambda r: (r["micro_usd_per_landed_change"] / 1e6) if r.get("micro_usd_per_landed_change") else None,
    "claim_denials": lambda r: r.get("claim_denials", 0),
    "edits_blocked": lambda r: r.get("edits_blocked", 0),
    "blocked_share": blocked_share,
    "agents_with_unlanded_work_at_end": lambda r: r.get("agents_with_unlanded_work_at_end"),
    "stop_hook_blocks": lambda r: r.get("stop_hook_blocks"),
    "speedup": lambda r: r.get("speedup"),
    # Descriptive, not in the pre-registration: how long cells and agents ran.
    "cell_wall_s": lambda r: (r["wall_ms"] / 1000) if r.get("wall_ms") else None,
    "agent_wall_s_mean": lambda r: (sum(w for w in r["agent_wall_ms"] if w) / 1000 / len([w for w in r["agent_wall_ms"] if w]))
    if any(r.get("agent_wall_ms") or []) else None,
    "blocked_s": lambda r: (r.get("blocked_ms_total") or 0) / 1000,
    "agents_with_work_on_trunk": lambda r: r.get("agents_with_work_on_trunk"),
}


# Only cells run with this harness count (results/collide/prereg_run2_amendment1.json).
HARNESS_VERSION = 3


def left_out_why(r: dict, version: int = HARNESS_VERSION) -> str | None:
    if r.get("aborted") or r.get("excluded"):
        return r.get("aborted") or r.get("excluded")
    if r.get("harness_version") != version:
        return f"harness version {r.get('harness_version')}, not {version}"
    return None


def usable(r: dict, version: int = HARNESS_VERSION) -> bool:
    return not r.get("simulated") and left_out_why(r, version) is None


def one_build(rows: list[dict]) -> list[dict]:
    """The distinct builds the rows ran on. The none arm runs no simon, so its
    missing simon hash matches any; every other field must agree."""
    simons = sorted({(r.get("build") or {}).get("simon_sha256") for r in rows} - {None})
    out = []
    for r in rows:
        b = dict(r.get("build") or {})
        if b.get("simon_sha256") is None and len(simons) == 1:
            b["simon_sha256"] = simons[0]
        if b not in out:
            out.append(b)
    return out


def stats(vals: list) -> dict | None:
    vals = [v for v in vals if v is not None]
    if not vals:
        return None
    return {"mean": round(mean(vals), 4), "sd": round(stdev(vals), 4) if len(vals) > 1 else None,
            "min": round(min(vals), 4), "max": round(max(vals), 4), "n": len(vals)}


class Table:
    def __init__(self, rows: list[dict], version: int = HARNESS_VERSION):
        self.rows = [r for r in rows if usable(r, version)]
        self.left_out = [{"run_id": r["run_id"], "why": left_out_why(r, version)}
                         for r in rows if not r.get("simulated") and not usable(r, version)]
        self.ns = sorted({r["agents"] for r in self.rows})

    def cells(self, arm: str, n: int) -> list[dict]:
        return [r for r in self.rows if r["arm"] == arm and r["agents"] == n]

    def stat(self, metric: str, arm: str, n: int) -> dict | None:
        return stats([METRICS[metric](r) for r in self.cells(arm, n)])

    def block(self, arm: str, n: int) -> dict:
        return {"cells": [r["run_id"] for r in self.cells(arm, n)],
                **{m: self.stat(m, arm, n) for m in METRICS}}


def compare(t: Table, metric: str, a: str, b: str, n: int, op: str) -> dict:
    """Does arm a stand in relation op to arm b on the mean of metric at N=n?"""
    sa, sb = t.stat(metric, a, n), t.stat(metric, b, n)
    claim = f"{a} {op} {b} in {metric} at N={n}"
    if not sa or not sb:
        return {"claim": claim, "result": "untestable", "detail": "a cell it needs did not run"}
    x, y = sa["mean"], sb["mean"]
    held = {"<": x < y, "<=": x <= y, ">=": x >= y, ">": x > y}[op]
    clear = (sa["max"] < sb["min"]) if op in ("<", "<=") else (sa["min"] > sb["max"])
    return {"claim": claim, "result": "held" if held else "failed", "clear": bool(clear and held),
            "values": {a: sa, b: sb}}


def fired(t: Table, claim: str, test) -> dict:
    try:
        hit = test()
    except KeyError:
        hit = None
    return {"claim": claim, "result": "untestable" if hit is None else ("fired" if hit else "did_not_fire")}


def mean_of(t: Table, metric: str, arm: str, n: int) -> float:
    s = t.stat(metric, arm, n)
    if not s:
        raise KeyError(metric)
    return s["mean"]


def evaluate(t: Table) -> list[dict]:
    big = 8 if 8 in t.ns else (max(t.ns) if t.ns else 8)
    out = []

    def pred(pid, direction, against):
        dirs = [d for d in direction if d["result"] != "untestable"]
        fired_any = any(c["result"] == "fired" for c in against)
        if fired_any:
            verdict = "failed"
        elif dirs and all(d["result"] == "held" for d in dirs) and len(dirs) == len(direction):
            verdict = "held"
        elif dirs and all(d["result"] == "failed" for d in dirs):
            verdict = "failed"
        else:
            verdict = "inconclusive" if not dirs or len(dirs) < len(direction) else "mixed"
        out.append({"id": pid, "direction_checks": direction, "counts_against_checks": against, "verdict": verdict})

    # P1 collision failures
    d = [compare(t, "collision_failures", a, b, big, "<") for a, b in PAIRS]
    d += [compare(t, "collision_failures", a, b, 4, "<=") for a, b in PAIRS if big != 4]
    pred("P1", d, [fired(t, f"at N={big}, {a} >= {b} while {b} averages at least 1",
                         lambda a=a, b=b: mean_of(t, "collision_failures", b, big) >= 1
                         and mean_of(t, "collision_failures", a, big) >= mean_of(t, "collision_failures", b, big))
                   for a, b in PAIRS])
    # P2 wasted share
    d = [compare(t, "wasted_share", a, b, n, "<=") for n in sorted(set(t.ns) | {4, big}) for a, b in PAIRS]

    def p2(a, b):
        ns = [n for n in (4, big) if t.stat("wasted_share", a, n) and t.stat("wasted_share", b, n)]
        if len(ns) < len({4, big}):
            return None
        return all(mean_of(t, "wasted_share", a, n) > mean_of(t, "wasted_share", b, n) + 0.05 for n in ns)
    pred("P2", d, [fired(t, f"{a} > {b} + 0.05 at both N", lambda a=a, b=b: p2(a, b)) for a, b in PAIRS])
    # P3 spend per landed change
    d = [compare(t, "usd_per_landed_change", a, b, big, "<=") for a, b in PAIRS]
    pred("P3", d, [fired(t, f"{a} more than 20% above {b} at N={big}",
                         lambda a=a, b=b: mean_of(t, "usd_per_landed_change", a, big) > 1.2 * mean_of(t, "usd_per_landed_change", b, big))
                   for a, b in PAIRS])
    # P4 landed changes
    d = [compare(t, "landed_changes", a, b, big, ">=") for a, b in PAIRS]
    pred("P4", d, [fired(t, f"{a} more than 20% below {b} at N={big}",
                         lambda a=a, b=b: mean_of(t, "landed_changes", a, big) < 0.8 * mean_of(t, "landed_changes", b, big))
                   for a, b in PAIRS])
    # P5 landings per agent
    d = []
    for arm in ARMS:
        s = t.stat("landings_per_agent", arm, 4)
        d.append({"claim": f"{arm} averages at least 1.5 landings per agent at N=4",
                  "result": "untestable" if not s else ("held" if s["mean"] >= 1.5 else "failed"), "value": s})
    low = [f"{arm} N={n}" for arm in ARMS for n in t.ns
           if t.stat("landings_per_agent", arm, n) and t.stat("landings_per_agent", arm, n)["mean"] < 1.0]
    pred("P5", d, [{"claim": "any (arm, N) averaging below 1.0", "result": "fired" if low else "did_not_fire", "where": low}])
    # P6 trunk broken in the gate arms
    d = []
    for arm in ("gate", "both"):
        for n in t.ns:
            s = t.stat("trunk_broken", arm, n)
            d.append({"claim": f"trunk_broken is 0 in {arm} at N={n}",
                      "result": "untestable" if not s else ("held" if s["max"] == 0 else "failed")})
    pred("P6", d, [{"claim": "any trunk_broken in gate or both",
                    "result": "fired" if any(x["result"] == "failed" for x in d) else "did_not_fire"}])
    # P7 blocked share
    d, against = [], []
    for arm in ("claims", "both"):
        for n in t.ns:
            s = t.stat("blocked_share", arm, n)
            d.append({"claim": f"{arm} blocked_share at most 0.20 at N={n}",
                      "result": "untestable" if not s else ("held" if s["mean"] <= 0.20 else "failed"), "value": s})
            against.append({"claim": f"{arm} above 0.30 at N={n}",
                            "result": "untestable" if not s else ("fired" if s["mean"] > 0.30 else "did_not_fire")})
    pred("P7", d, against)
    return out


def verdict(t: Table, preds: list[dict]) -> tuple[str, str]:
    by = {p["id"]: p for p in preds}
    big = 8 if 8 in t.ns else (max(t.ns) if t.ns else 8)
    need = [(arm, big) for arm in ARMS]
    if any(len(t.cells(arm, n)) < 2 for arm, n in need):
        short = [f"{arm} N={n} ({len(t.cells(arm, n))} cells)" for arm, n in need if len(t.cells(arm, n)) < 2]
        prefix = "Too few usable cells to judge yet (" + ", ".join(short) + "). "
    else:
        prefix = ""
    against = lambda pid: any(c["result"] == "fired" for c in by[pid]["counts_against_checks"])  # noqa: E731
    if against("P2") or against("P3"):
        v = "not_supported"
    else:
        ok = all(c["result"] == "held" for pid in ("P2", "P3") for c in by[pid]["direction_checks"]
                 if f"N={big}" in c["claim"])
        v = "supported" if ok and not any(against(p) for p in ("P1", "P4")) else "mixed"
    if prefix:
        v = "inconclusive"

    def m(metric, arm, fmt):
        st = t.stat(metric, arm, big)
        if not st:
            return f"{arm} n/a"
        if st["n"] == 1:
            return f"{arm} {fmt(st['mean'])}"
        return f"{arm} {fmt(st['mean'])} ({fmt(st['min'])} to {fmt(st['max'])})"
    pct = lambda x: f"{x:.0%}"  # noqa: E731
    usd = lambda x: f"${x:.2f}"  # noqa: E731
    counts = sorted({len(t.cells(arm, big)) for arm in ARMS})
    line = (f"Run 2, N={big}, {'/'.join(map(str, counts))} cells per arm, mean (range over seeds): "
            f"wasted share {', '.join(m('wasted_share', a, pct) for a in ARMS)}; "
            f"spend per landed change {', '.join(m('usd_per_landed_change', a, usd) for a in ARMS)}; "
            f"landed changes {', '.join(m('landed_changes', a, lambda x: f'{x:g}') for a in ARMS)}; "
            f"cell wall time {', '.join(m('cell_wall_s', a, lambda x: f'{x:.0f} s') for a in ARMS)}; "
            f"blocked share of agent time {', '.join(m('blocked_share', a, lambda x: f'{x:.1%}') for a in ARMS)}; "
            f"pre-registered verdict: {v.replace('_', ' ')}.")
    return v, prefix + line


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="collide-run2", description=__doc__)
    ap.add_argument("--dir", type=Path, default=REPO / "results" / "collide" / "run2")
    ap.add_argument("--prereg", type=Path, default=REPO / "results" / "collide" / "prereg_run2.json")
    args = ap.parse_args(argv)
    rows = [json.loads(p.read_text()) for p in sorted((args.dir / "cells").glob("*/row.json"))]
    t = Table(rows)
    prereg = json.loads(args.prereg.read_text())
    preds = evaluate(t)
    v, line = verdict(t, preds)
    text = {p["id"]: p for p in prereg["predictions"]}
    for p in preds:
        p.update({k: text[p["id"]][k] for k in ("metric", "direction", "counts_against")})
    builds = one_build(t.rows)
    if len(builds) > 1:
        v, line = "invalid", f"The usable cells come from {len(builds)} different builds; run 2 needs one. " + line
    summary = {
        "schema": "dibs-collide/run2-summary/v1",
        "verdict": v,
        "one_line": line,
        "build": builds,
        "verdict_rule": prereg["verdict_rule"],
        "prereg": "results/collide/prereg_run2.json",
        "prereg_recorded_at": prereg["recorded_at"],
        "amendments": ["results/collide/prereg_run2_amendment1.json"],
        "harness_version": HARNESS_VERSION,
        "team_sizes_run": t.ns,
        "cells_used": [r["run_id"] for r in t.rows],
        "cells_left_out": t.left_out,
        "by_arm_and_n": {f"{arm} N={n}": t.block(arm, n) for n in t.ns for arm in ARMS},
        "metric_definitions": prereg["metrics"],
        "cells": rows,
    }
    vs = {"schema": "dibs-collide/vs-prereg/v2", "prereg": "results/collide/prereg_run2.json",
          "prereg_recorded_at": prereg["recorded_at"], "verdict": v, "one_line": line,
          "rules": prereg["metrics"]["how_arms_are_compared"], "predictions": preds}
    args.dir.mkdir(parents=True, exist_ok=True)
    (args.dir / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    (args.dir / "vs_prereg.json").write_text(json.dumps(vs, indent=2) + "\n")
    print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
