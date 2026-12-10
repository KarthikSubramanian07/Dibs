"""Compute the task-surface footprints and overlap metrics for the four tasks.

    python -m tasksurface.run [--tasks git,numpy,sqlite,sqlglot] [--out DIR]

Writes ``summary.json`` and ``footprints/<task>.json`` into ``--out``
(default ``results/tasksurface``). The comparison with the published curves
and the verdict are made by ``tasksurface.verdict`` from these files and the
pre-registration.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path

from . import metrics as M
from . import sources, surface, workloads
from .graph import Graph
from .index import index_surface

REPO = Path(__file__).resolve().parents[3]
K_PRIMARY = 3
K_SENS = (1, 3, 10)
DEPTH_SECONDARY = 3


def dibs_binary() -> str:
    for cand in (os.environ.get("DIBS_BIN"), REPO / "target" / "release" / "dibs", shutil.which("dibs")):
        if cand and Path(cand).exists():
            return str(cand)
    subprocess.run(["cargo", "build", "--release", "-j", "4", "-p", "dibs-cli"], cwd=REPO, check=True)
    return str(REPO / "target" / "release" / "dibs")


def resolve(g: Graph, name: str) -> list[str]:
    hits = [h for h in g.resolve(name) if g.units[h].callable]
    for cname in g.bindings.get(name, ()):
        hits += [h for h in g.by_name.get(cname, ()) if g.units[h].callable]
    return sorted(set(hits))


def entry_sets(task: str, g: Graph, bench: Path, wl: dict) -> dict[str, dict]:
    out = {}
    for name, spec in wl.items():
        names = list(spec.get("entries", []))
        if task == "sqlite":
            drv = bench / "tasks" / workloads.TASKS["sqlite"]["bench_task"] / "environment" / "workload" / "driver"
            names = workloads.sqlite_api_names(drv, spec["driver"]) + list(spec["features"])
        ents, unresolved = set(), []
        for n in names:
            r = resolve(g, n)
            (ents.update(r) if r else unresolved.append(n))
        for mod in spec.get("modules", []):
            ents.update(k for k, u in g.units.items() if u.callable and u.path == mod)
        banned = set()
        for n in spec.get("banned", []):
            banned.update(resolve(g, n))
        out[name] = {"entry_names": names, "entries": sorted(ents), "unresolved": unresolved,
                     "banned": sorted(banned), "modules": spec.get("modules", [])}
    return out


def overlap_block(fp: dict[str, set], k: int = K_PRIMARY) -> dict:
    names = list(fp)
    rnd = lambda m: [[round(v, 4) for v in row] for row in m]  # noqa: E731
    qd = {kk: M.q_diff(fp, kk) for kk in K_SENS}
    qt = {kk: M.q_team(fp, kk) for kk in K_SENS}
    return {
        "workloads": names,
        "footprint_sizes": {n: len(fp[n]) for n in names},
        "union_size": len(set().union(*fp.values())) if fp else 0,
        "intersection_size": len(set.intersection(*fp.values())) if fp else 0,
        "jaccard": rnd(M.matrix(fp, M.jaccard)),
        "shared_share": rnd(M.matrix(fp, M.shared_share)),
        "q_matrix_k3": rnd(M.q_matrix(fp, k)),
        "mean_pairwise_jaccard": round(M.mean_offdiag(fp, M.jaccard), 4),
        "mean_shared_share": round(M.mean_offdiag(fp, lambda a, b: (M.shared_share(a, b) + M.shared_share(b, a)) / 2), 4),
        "n_eff": {
            "jaccard": round(M.n_eff_jaccard(fp), 3),
            "spectral": round(M.n_eff_spectral(fp), 3),
            "union": round(M.n_eff_union(fp), 3),
        },
        "q_diff": {str(kk): round(v, 6) for kk, v in qd.items()},
        "q_team": {str(kk): round(v, 6) for kk, v in qt.items()},
        "headcount_50": {
            "q_team": {str(kk): M.capacity(v, 0.5) for kk, v in qt.items()},
            "q_diff": {str(kk): M.capacity(v, 0.5) for kk, v in qd.items()},
        },
        "headcount_10": {"q_team": {str(kk): M.capacity(v, 0.1) for kk, v in qt.items()}},
    }


def analyse(task: str, dibs: str, bench: Path) -> tuple[dict, dict]:
    spec = workloads.TASKS[task]
    src = sources.source(spec["source"])
    policy = surface.load_policy(bench, spec["bench_task"])
    files = surface.editable_files(src, policy)
    t0 = time.time()
    units, report = index_surface(dibs, src, files)
    bindings = report.pop("bindings")
    g = Graph(units, bindings)
    calls = g.callables()
    by_file = Counter(g.units[c].path for c in calls)

    variants = {"primary": spec["workloads"]}
    if task == "sqlite":
        variants["with_plant_facets_12"] = {**spec["workloads"], **workloads.SQLITE_FACETS}
    if task == "numpy":
        variants["operations_list_15"] = {k: {"entries": v} for k, v in workloads.NUMPY_OPERATIONS.items()}

    out = {
        "task": task,
        "bench_task": spec["bench_task"],
        "source": sources.SOURCES[spec["source"]],
        "policy": {k: v for k, v in policy.items() if k != "allowed_files"},
        "surface_files": len(files),
        "surface_files_with_functions": len(by_file),
        "surface_functions": len(calls),
        "index": report,
        "graph": g.stats(),
        "variants": {},
    }
    footprints = {}
    for vname, wl in variants.items():
        ents = entry_sets(task, g, bench, wl)
        full = {w: g.reach(e["entries"], e["banned"]) for w, e in ents.items()}
        near = {w: g.reach(e["entries"], e["banned"], max_depth=DEPTH_SECONDARY) for w, e in ents.items()}
        out["variants"][vname] = {
            "workload_count": len(wl),
            "entries": {w: {k: (v if k != "entries" else len(v)) for k, v in e.items() if k not in ("banned",)} | {"banned": len(e["banned"])} for w, e in ents.items()},
            "full_reach": overlap_block(full),
            "near_reach_depth3": overlap_block(near),
            "footprint_files": {w: dict(Counter(g.units[f].path for f in s).most_common(8)) for w, s in full.items()},
        }
        footprints[vname] = {
            "full_reach": {w: sorted(s) for w, s in full.items()},
            "near_reach_depth3": {w: sorted(s) for w, s in near.items()},
            "entries": {w: e["entries"] for w, e in ents.items()},
        }
    out["seconds"] = round(time.time() - t0, 1)
    return out, footprints


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tasks", default="numpy,sqlite,sqlglot,git")
    ap.add_argument("--out", default=str(REPO / "results" / "tasksurface"))
    args = ap.parse_args(argv)
    out = Path(args.out)
    (out / "footprints").mkdir(parents=True, exist_ok=True)
    dibs = dibs_binary()
    bench = sources.bench()
    results = {}
    for task in args.tasks.split(","):
        print(f"[tasksurface] {task}: indexing and reaching", file=sys.stderr, flush=True)
        res, fps = analyse(task, dibs, bench)
        results[task] = res
        (out / "footprints" / f"{task}.json").write_text(json.dumps(fps, indent=0, sort_keys=True))
        p = res["variants"]["primary"]["full_reach"]
        print(f"[tasksurface] {task}: F={res['surface_functions']} W={len(p['workloads'])} "
              f"n_eff={p['n_eff']} q_team3={p['q_team']['3']} H50={p['headcount_50']['q_team']['3']} "
              f"({res['seconds']} s)", file=sys.stderr, flush=True)
    (out / "measurements.json").write_text(json.dumps({"schema": "dibs-tasksurface/measurements/v1", "tasks": results}, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
