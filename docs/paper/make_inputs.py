"""Read the result files of this repository and write everything the paper needs.

Outputs, all under docs/paper/:

- build/numbers.json   every number the paper prints, as display strings, plus tables
- build/fig_*.svg      the figures
- SOURCES.md           one row per number: key, value, file, field, and the file's SHA-256

The paper (paper.typ) reads build/numbers.json and nothing else for its numbers,
so a number cannot appear in the PDF without a row in SOURCES.md. A result that
is not on disk yet is reported as "in progress" and contributes no number.
results/replay/fleet/conflicts.json may still be rewritten while the fleet
finishes; it is read at build time and the commit it was read at is printed.

Run from the repository root:

    uv run --project model python docs/paper/make_inputs.py
"""

from __future__ import annotations

import csv
import hashlib
import json
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
PAPER = ROOT / "docs" / "paper"
BUILD = PAPER / "build"
sys.path.insert(0, str(ROOT / "model"))

from dibs_model import capacity as cap  # noqa: E402

N: dict[str, str] = {}
ROWS: list[dict[str, str]] = []
TABLES: dict[str, Any] = {}
_HASH: dict[str, str] = {}


def rel(p: Path) -> str:
    return str(p.resolve().relative_to(ROOT))


def sha(p: Path) -> str:
    k = rel(p)
    if k not in _HASH:
        _HASH[k] = hashlib.sha256(p.read_bytes()).hexdigest()
    return _HASH[k]


def read_json(p: Path, tries: int = 20, wait: float = 0.5) -> Any:
    """Parse a JSON file, retrying while another process is rewriting it.

    The fleet collector rewrites its result files in place; a read that lands
    between truncate and write sees an empty or half-written file. The bytes
    that parse are the bytes hashed, so SOURCES.md names exactly what was read.
    """
    import time

    last: Exception | None = None
    for _ in range(tries):
        raw = p.read_bytes()
        try:
            doc = json.loads(raw)
        except json.JSONDecodeError as e:
            last = e
            time.sleep(wait)
            continue
        _HASH[rel(p)] = hashlib.sha256(raw).hexdigest()
        return doc
    raise SystemExit(f"{rel(p)} did not parse after {tries} tries: {last}")


def load(path: str) -> dict:
    return read_json(ROOT / path)


def put(key: str, value: str, src: str, field: str) -> None:
    """Record one printed number and where it came from."""
    if key in N and N[key] != value:
        raise SystemExit(f"key {key} set twice with different values")
    N[key] = value
    ROWS.append({"key": key, "value": value, "src": src, "field": field})


def f(x: float, d: int) -> str:
    return f"{x:.{d}f}"


def comma(x: float | int) -> str:
    return f"{int(round(x)):,}"


def pct(x: float, d: int = 1) -> str:
    return f"{100 * x:.{d}f}%"


def usd(x: float) -> str:
    return f"${x:,.2f}"


# ---------------------------------------------------------------------------
# 1. Published points (Replit Frontier chart data, copied into the CSV)
# ---------------------------------------------------------------------------

CSV = "model/data/frontier_headcount.csv"


def published() -> list[dict]:
    p = ROOT / CSV
    sha(p)
    rows = list(csv.DictReader(p.open()))
    for r in rows:
        r["agents"] = int(r["agents"])
        r["median_speedup_x"] = float(r["median_speedup_x"])
        r["cost_usd"] = float(r["cost_usd"])
    return rows


def do_published(rows: list[dict]) -> None:
    def pick(task, model, n):
        (r,) = [r for r in rows if r["task"] == task and r["model_key"] == model and r["agents"] == n]
        return r

    for task, model, n, d in [
        ("git", "opus", 1, 3), ("git", "opus", 32, 3), ("git", "opus", 16, 3),
        ("numpy", "opus", 1, 2), ("numpy", "opus", 32, 2),
        ("git", "astra62", 1, 3), ("git", "astra62", 32, 3),
    ]:
        r = pick(task, model, n)
        put(f"pub.{task}.{model}.{n}.speedup", f(r["median_speedup_x"], d), CSV,
            f"task={task}, model_key={model}, agents={n}: median_speedup_x")
        put(f"pub.{task}.{model}.{n}.cost", usd(r["cost_usd"]), CSV,
            f"task={task}, model_key={model}, agents={n}: cost_usd")
    import re as _re

    for task in ("git", "numpy"):
        sub = next(r["task_subtitle"] for r in rows if r["task"] == task)
        put(f"pub.{task}.workloads", _re.search(r"(\d+)\s+(?:Intel\s+)?workloads", sub).group(1), CSV,
            f"task_subtitle of task={task}: '{sub}'")
    put("pub.points", str(len(rows)), CSV, "row count")
    sizes_ = sorted({r["agents"] for r in rows})
    put("pub.size.min", str(sizes_[0]), CSV, "min agents")
    put("pub.size.max", str(sizes_[-1]), CSV, "max agents")
    put("pub.size.second", str(sizes_[-2]), CSV, "second-largest agents (held-out fits use sizes up to it)")
    put("pub.opus.name", next(r["model"] for r in rows if r["model_key"] == "opus"), CSV, "model of model_key=opus")
    put("pub.curves", str(len({(r['task'], r['model_key']) for r in rows})), CSV, "distinct (task, model_key)")
    put("pub.models", str(len({r['model_key'] for r in rows})), CSV, "distinct model_key")
    put("pub.tasks", str(len({r['task'] for r in rows})), CSV, "distinct task")
    sizes = sorted({r["agents"] for r in rows})
    put("pub.sizes", ", ".join(map(str, sizes[:-1])) + " and " + str(sizes[-1]), CSV, "distinct agents")
    TABLES["published"] = rows


# ---------------------------------------------------------------------------
# 2. Fits, held-out test, cost (results/model)
# ---------------------------------------------------------------------------


def do_model() -> None:
    S = "results/model/summary.json"
    s = load(S)
    sc = s["provenance"]["source_check"]
    put("model.source_check.values", str(sc["values_compared"]), S, "provenance.source_check.values_compared")
    put("model.source_check.mismatches", str(len(sc["mismatches"])), S, "provenance.source_check.mismatches (length)")
    put("model.source_check.date", sc["fetched_utc"][:10], S, "provenance.source_check.fetched_utc")
    names = {"amdahl": "Amdahl, per curve", "usl": "USL, per curve", "collision": "Collision model, joint"}
    comp = []
    for k in ("amdahl", "usl", "collision"):
        c = s["comparison"][k]
        for fld, val in (("params", str(c["params"])), ("rss_log", f(c["rss_log"], 3)),
                         ("aic", f(c["aic"], 1)), ("bic", f(c["bic"], 1))):
            put(f"model.comp.{k}.{fld}", val, S, f"comparison.{k}.{fld}")
        comp.append({"model": names[k], "params": str(c["params"]), "rss": f(c["rss_log"], 3),
                     "aic": f(c["aic"], 1), "bic": f(c["bic"], 1)})
    TABLES["comparison"] = comp
    best_aic = min(("amdahl", "usl", "collision"), key=lambda k: s["comparison"][k]["aic"])
    best_bic = min(("amdahl", "usl", "collision"), key=lambda k: s["comparison"][k]["bic"])
    put("model.best_aic", names[best_aic], S, "argmin comparison.*.aic")
    put("model.best_bic", names[best_bic], S, "argmin comparison.*.bic")

    ho = []
    hn = {"amdahl": "Amdahl, per curve", "usl": "USL, per curve", "collision": "Collision model, joint",
          "carry_forward": "Carry S(16) forward"}
    for k in ("amdahl", "usl", "collision", "carry_forward"):
        h = s["held_out_N32"][k]
        put(f"model.ho.{k}.rmse", f(h["rmse_log"], 3), S, f"held_out_N32.{k}.rmse_log")
        put(f"model.ho.{k}.median", f(h["median_abs_pct"], 1) + "%", S, f"held_out_N32.{k}.median_abs_pct")
        put(f"model.ho.{k}.worst", f(h["worst_abs_pct"], 1) + "%", S, f"held_out_N32.{k}.worst_abs_pct")
        ho.append({"method": hn[k], "rmse": N[f"model.ho.{k}.rmse"], "median": N[f"model.ho.{k}.median"],
                   "worst": N[f"model.ho.{k}.worst"]})
    TABLES["held_out"] = ho
    best = min(s["held_out_N32"], key=lambda k: s["held_out_N32"][k]["rmse_log"])
    put("model.ho.best", hn[best], S, "argmin held_out_N32.*.rmse_log")

    idn = s["identification"]
    put("model.id.kappa.identified", str(idn["usl.kappa"].get("identified", 0)), S, "identification.usl.kappa.identified")
    put("model.id.kappa.upper", str(idn["usl.kappa"].get("upper bound only", 0)), S, "identification.usl.kappa['upper bound only']")
    put("model.id.sigma.lower", str(idn["usl.sigma"].get("lower bound only", 0)), S, "identification.usl.sigma['lower bound only']")
    put("model.id.sigma.identified", str(idn["usl.sigma"].get("identified", 0)), S, "identification.usl.sigma.identified")
    put("model.id.single", str(idn["usl.single"].get("identified", 0)), S, "identification.usl.single.identified")
    bg = idn["collision.beta_and_gamma"]
    put("model.id.bg.identified", str(bg.get("identified", 0)), S, "identification['collision.beta_and_gamma'].identified")
    put("model.id.bg.total", str(sum(bg.values())), S, "identification['collision.beta_and_gamma'] (sum)")
    g = s["collision_law"]["gamma"]["numpy"]
    put("model.gamma.numpy", f(g["estimate"], 1), S, "collision_law.gamma.numpy.estimate")
    put("model.gamma.numpy.lo", f(g["lo"], 1), S, "collision_law.gamma.numpy.lo")

    cost = s["cost"]
    go = cost["git/opus"]
    put("cost.git.opus.gain", pct(go["speedup_over_solo"] - 1), S, "cost['git/opus'].speedup_over_solo minus 1")
    put("cost.git.opus.costx", f(go["cost_over_solo"], 1), S, "cost['git/opus'].cost_over_solo")
    put("cost.git.opus.gainx", f(go["speedup_over_solo"], 2), S, "cost['git/opus'].speedup_over_solo")
    put("cost.git.opus.marginal", "$" + comma(go["32_agents"]["marginal_dollars_per_unit_gain"]), S,
        "cost['git/opus']['32_agents'].marginal_dollars_per_unit_gain")
    put("cost.git.opus.solo_per_x", usd(go["solo"]["dollars_per_unit_gain"]), S, "cost['git/opus'].solo.dollars_per_unit_gain")
    put("cost.git.opus.32_per_x", "$" + comma(go["32_agents"]["dollars_per_unit_gain"]), S,
        "cost['git/opus']['32_agents'].dollars_per_unit_gain")
    no = cost["numpy/opus"]
    put("cost.numpy.opus.gainx", f(no["speedup_over_solo"], 2), S, "cost['numpy/opus'].speedup_over_solo")
    put("cost.numpy.opus.costx", f(no["cost_over_solo"], 1), S, "cost['numpy/opus'].cost_over_solo")
    put("cost.configs", str(cost["team_configurations"]), S, "cost.team_configurations")
    put("cost.beat_solo", str(cost["team_configurations_that_beat_solo"]), S, "cost.team_configurations_that_beat_solo")
    put("cost.cheaper", str(cost["team_configurations_cheaper_per_unit_gain_than_solo"]), S,
        "cost.team_configurations_cheaper_per_unit_gain_than_solo")

    F = "results/model/fits.json"
    fits = load(F)
    by = {c["curve"]: c for c in fits["curves"]}
    for curve, key in (("git/astra62", "git.astra62"), ("sqlglot/astra62", "sqlglot.astra62"), ("git/opus", "git.opus")):
        u = by[curve]["laws"]["usl"]
        iv = u["intervals"]
        put(f"fit.{key}.kappa", f"{u['kappa']:.4f}", F, f"curves[{curve}].laws.usl.kappa")
        put(f"fit.{key}.kappa.lo", f"{iv['kappa']['lo']:.4f}", F, f"curves[{curve}].laws.usl.intervals.kappa.lo")
        put(f"fit.{key}.kappa.hi", f"{iv['kappa']['hi']:.4f}", F, f"curves[{curve}].laws.usl.intervals.kappa.hi")
        put(f"fit.{key}.sigma", f(u["sigma"], 2), F, f"curves[{curve}].laws.usl.sigma")
        put(f"fit.{key}.sigma.lo", f(iv["sigma"]["lo"], 2), F, f"curves[{curve}].laws.usl.intervals.sigma.lo")
        if u.get("peak_agents"):
            put(f"fit.{key}.peak", f(u["peak_agents"], 1), F, f"curves[{curve}].laws.usl.peak_agents")
    TABLES["fit_curves"] = [
        {"curve": c["curve"], "agents": c["agents"], "speedup": c["speedup"],
         "usl": c["laws"]["usl"]["fitted"], "amdahl": c["laws"]["amdahl"]["fitted"]}
        for c in fits["curves"]
    ]
    TABLES["held_out_curves"] = fits["held_out"]["curves"]

    P = "results/model/prediction.json"
    pr = load(P)
    curves = {c["curve"]: c for c in pr["curves"]}
    rcurves = {c["curve"]: c for c in pr["sensitivity_random_pairs"]["curves"]}
    put("pred.R", f(curves["git/opus"]["reduction_R"], 2), P, "curves[git/opus].reduction_R")
    put("pred.R.random", f(rcurves["git/opus"]["reduction_R"], 2), P,
        "sensitivity_random_pairs.curves[git/opus].reduction_R")
    put("pred.curves", str(len(curves)), P, "curves (length)")
    for curve in ("git/opus", "git/astra62"):
        k = curve.replace("/", ".")
        reg = curves[curve]["regimes"]
        for regime in ("file", "function_cautious", "function_generous"):
            (pt,) = [p for p in reg[regime] if p["agents"] == 32]
            for fld in ("speedup", "lo", "hi"):
                if fld in pt:
                    put(f"pred.{k}.{regime}.32" + ("" if fld == "speedup" else "." + fld), f(pt[fld], 2), P,
                        f"curves[{curve}].regimes.{regime}[agents=32].{fld}")
        put(f"pred.{k}.phi_r", f(curves[curve]["implied_phi_r"]["estimate"], 3), P,
            f"curves[{curve}].implied_phi_r.estimate")
    put("pred.draws", comma(curves["git/opus"]["draws"]), P, "curves[git/opus].draws")
    TABLES["pred_assumptions"] = pr["assumptions"]


# ---------------------------------------------------------------------------
# 3. Capacity and replay (results/replay, results/replay/fleet)
# ---------------------------------------------------------------------------


def do_capacity() -> None:
    # Git in detail, from the local replay report: windows, intervals, random pairs.
    G = "results/replay/git.json"
    doc = load(G)
    (ov,) = cap._read_doc(doc, G)
    t = cap.repo_table(ov)
    git = {}
    for gname in ("file", "function"):
        gr = t["grains"][gname]
        hd = gr["headline"]
        git[gname] = {
            "units": gr["units"], "mean_footprint": gr["mean_footprint"],
            "q": hd["q"], "q_lo": hd["q_interval"][0], "q_hi": hd["q_interval"][1],
            "n50": hd["capacity"]["50%"]["agents"], "n50_range": hd["capacity"]["50%"]["range"],
            "n10": hd["capacity"]["10%"]["agents"],
            "pairs32": hd["at_team_size"]["32"]["expected_colliding_pairs"],
            "closed8": hd["at_team_size"]["8"]["p_some_pair_collides_closed_form"],
            "random_q": gr["sensitivity_random_pairs"]["q"],
            "random_n50": gr["sensitivity_random_pairs"]["capacity"]["50%"]["agents"],
            "windows": gr["measured_windows"]["points"],
            "measured50": gr["measured_windows"]["capacity"]["50%"],
        }
    for gname in ("file", "function"):
        g = git[gname]
        put(f"cap.git.{gname}.q", pct(g["q"]), G, f"collide.granularities.{gname}.pair_adjacent.p")
        put(f"cap.git.{gname}.q.lo", pct(g["q_lo"]), G, f"collide.granularities.{gname}.pair_adjacent.lo")
        put(f"cap.git.{gname}.q.hi", pct(g["q_hi"]), G, f"collide.granularities.{gname}.pair_adjacent.hi")
        put(f"cap.git.{gname}.n50", str(g["n50"]), G, f"derived: dibs_model.capacity.capacity(q, 0.5), {gname} level")
        lo, hi = g["n50_range"]
        put(f"cap.git.{gname}.n50.range", f"{lo} to {hi}" if lo != hi else str(lo), G,
            f"derived: capacity at the ends of the {gname} q interval")
        put(f"cap.git.{gname}.n10", str(g["n10"]), G, f"derived: dibs_model.capacity.capacity(q, 0.1), {gname} level")
        put(f"cap.git.{gname}.random_q", pct(g["random_q"]), G, f"collide.granularities.{gname}.pair_random.p")
        put(f"cap.git.{gname}.random_n50", str(g["random_n50"]), G, f"derived: capacity(pair_random.p, 0.5), {gname} level")
        put(f"cap.git.{gname}.pairs32", f(g["pairs32"], 1), G, f"derived: q * 32 * 31 / 2, {gname} level")
        put(f"cap.git.{gname}.closed8", pct(g["closed8"], 0), G, f"derived: 1 - (1 - q)^28, {gname} level")
        w8 = next(w for w in g["windows"] if w["n"] == 8)
        put(f"cap.git.{gname}.window8", pct(w8["p"], 0), G, f"collide.granularities.{gname}.collisions[n=8].p")
        m = g["measured50"]
        put(f"cap.git.{gname}.measured50.lo", str(m["at_least"]), G, f"derived: largest window n with p <= 0.5 ({gname})")
        put(f"cap.git.{gname}.measured50.hi", str(m["below"]), G, f"derived: smallest window n with p > 0.5 ({gname})")
        put(f"cap.git.{gname}.units", comma(g["units"]), G, f"collide.granularities.{gname}.units")
        put(f"cap.git.{gname}.footprint", f(g["mean_footprint"], 1), G, f"collide.granularities.{gname}.mean_footprint")
    put("cap.git.R", f(git["function"]["q"] / git["file"]["q"], 2), G, "derived: function q / file q (adjacent pairs)")
    below = all(
        w["p"] <= cap.any_collision(git[g]["q"], w["n"]) + 1e-12 for g in ("file", "function") for w in git[g]["windows"]
    )
    put("cap.git.windows_below", "yes" if below else "no", G,
        "derived: every measured window p <= closed form at the same n, both grains")
    put("cap.git.window_sizes", ", ".join(str(w["n"]) for w in git["file"]["windows"]), G,
        "collide.granularities.file.collisions[].n (those reported)")
    put("cap.git.topics", comma(doc["collide"]["topics"]), G, "collide.topics")
    put("cap.git.span", f"{doc['collide']['span'][0][:4]} to {doc['collide']['span'][1][:4]}", G, "collide.span (years)")
    TABLES["git_windows"] = {g: git[g]["windows"] for g in ("file", "function")}
    TABLES["git_q"] = {g: git[g]["q"] for g in ("file", "function")}

    # Every repository the fleet returned, from its own headcount file.
    H = ROOT / "results/replay/fleet/headcount.json"
    S = ROOT / "results/replay/fleet/summary.json"
    if not (H.exists() and S.exists()):
        N["fleet.status"] = "in progress"
        TABLES["capacity"] = []
        TABLES["fleet_dropped"] = []
        return
    HS, SS = rel(H), rel(S)
    h = load(HS)
    s = load(SS)
    rows = {r["repo"]: r for r in s["repos"]}
    tot = s["total"]
    N["fleet.status"] = "returned"
    for k in ("repos_listed", "repos_replayed", "repos_dropped", "repos_failed", "repos_counted_only"):
        put(f"fleet.{k}", str(tot[k]), SS, f"total.{k}")
    put("fleet.merges_history", comma(tot["merges_in_history"]), SS, "total.merges_in_history")
    put("fleet.merges_extracted", comma(tot["merges_extracted"]), SS, "total.merges_extracted")
    put("fleet.git_conflicted", comma(tot["git_conflicted"]), SS, "total.git_conflicted")
    put("fleet.git_conflicted_pct", f(tot["git_conflicted_pct"], 1) + "%", SS, "total.git_conflicted_pct")
    put("fleet.engine_merges", comma(tot["engine_merges_replayed"]), SS, "total.engine_merges_replayed")
    put("fleet.conflicted_files", comma(tot["git_conflicted_files"]), SS, "total.git_conflicted_files")
    for eng, x in tot["engines_on_git_conflicted_files"].items():
        put(f"fleet.eng.{eng}.clean", comma(x["clean"]), SS, f"total.engines_on_git_conflicted_files.{eng}.clean")
        put(f"fleet.eng.{eng}.match", comma(x["clean_matches_maintainer_ws"]), SS,
            f"total.engines_on_git_conflicted_files.{eng}.clean_matches_maintainer_ws")
        put(f"fleet.eng.{eng}.clean.pct", pct(x["clean"] / tot["git_conflicted_files"]), SS,
            f"total.engines_on_git_conflicted_files.{eng}.clean / total.git_conflicted_files")
    sp = tot["collision_spread"]
    for k in ("file:2", "file:8", "function:2", "function:8"):
        g, n = k.split(":")
        put(f"fleet.spread.{g}.{n}.median", pct(sp[k]["median"]), SS, f"total.collision_spread['{k}'].median")
    put("fleet.run", h["runs"][0], HS, "runs[0]")
    put("fleet.workflow", ".github/workflows/replay-fleet.yml", SS, "workflow file named in results/replay/fleet/README.md")
    table = []
    names = [r["repo"].split("/")[1] for r in h["repositories"]]

    def slug_of(repo: str) -> str:
        # The repository name alone, unless two repositories share it (cli/cli and docker/cli).
        name = repo.split("/")[1]
        return name if names.count(name) == 1 else repo.replace("/", "_")

    for r in sorted(h["repositories"], key=lambda r: r["file"]["pair_overlap"]):
        fr = rows[r["repo"]]
        fl, fn = r["file"], r["function"]

        def rng(x, key):
            lo, hi = x[f"{key}_range"]
            return str(x[key]) if lo == hi else f"{x[key]} ({lo}-{hi})"

        hot = fl["hottest"][0]
        row = {
            "repo": r["repo"],
            "topics": comma(r["topics_used"]),
            "merges": f"{comma(fr['merges_extracted'])} of {comma(fr['merges_two_parent_in_history'])}",
            "engine": comma((fr.get("engines") or {}).get("merges_replayed") or 0),
            "q_file": pct(fl["pair_overlap"]), "n50_file": str(fl["headcount_50"]),
            "n50_file_range": fl["headcount_50_range"],
            "q_fn": pct(fn["pair_overlap"]), "n50_fn": str(fn["headcount_50"]),
            "n50_fn_range": fn["headcount_50_range"],
            "n50_fn_random": str(fn["headcount_50_random_pairs"]),
            "hot": hot["unit"], "hot_share": pct(hot["share_of_changes"], 0),
            "hot_fn": fn["hottest"][0]["unit"], "meff_file": comma(fl["effective_units"]), "units_file": comma(fl["units"]),
            "whole": r["whole_history"],
            "note": r.get("sample_note") or "",
        }
        table.append(row)
        base = f"repositories[repo={r['repo']}]"
        slug = slug_of(r["repo"])
        for k, fld, src in (("topics", f"{base}.topics_used", HS),
                            ("merges", f"repos[repo={r['repo']}].merges_extracted of merges_two_parent_in_history", SS),
                            ("engine", f"repos[repo={r['repo']}].engines.merges_replayed", SS),
                            ("q_file", f"{base}.file.pair_overlap", HS), ("n50_file", f"{base}.file.headcount_50", HS),
                            ("q_fn", f"{base}.function.pair_overlap", HS), ("n50_fn", f"{base}.function.headcount_50", HS),
                            ("n50_fn_random", f"{base}.function.headcount_50_random_pairs", HS),
                            ("hot", f"{base}.file.hottest[0].unit", HS), ("hot_share", f"{base}.file.hottest[0].share_of_changes", HS),
                            ("hot_fn", f"{base}.function.hottest[0].unit", HS), ("meff_file", f"{base}.file.effective_units", HS),
                            ("units_file", f"{base}.file.units", HS)):
            put(f"fleet.{slug}.{k}", row[k], src, fld)
    TABLES["capacity"] = table
    put("fleet.min_merges", str(tot["min_merges"]), SS, "total.min_merges")
    for g in ("file", "fn"):
        vals = [int(r[f"n50_{g}"]) for r in table]
        put(f"fleet.n50_{g}.min", str(min(vals)), HS, f"derived: min over repositories of {'file' if g == 'file' else 'function'}.headcount_50")
        put(f"fleet.n50_{g}.max", str(max(vals)), HS, f"derived: max over repositories of {'file' if g == 'file' else 'function'}.headcount_50")
    import statistics as _st

    for g in ("file", "fn"):
        vals = [int(r[f"n50_{g}"]) for r in table]
        put(f"fleet.n50_{g}.median", f"{_st.median(vals):g}", HS,
            f"derived: median over repositories of {'file' if g == 'file' else 'function'}.headcount_50")
        put(f"fleet.n50_{g}.le4", str(sum(v <= 4 for v in vals)), HS,
            f"derived: repositories with {'file' if g == 'file' else 'function'}.headcount_50 <= 4")
    put("fleet.fn_gain", str(sum(int(r["n50_fn"]) > int(r["n50_file"]) for r in table)), HS,
        "derived: repositories whose function headcount_50 exceeds the file headcount_50")
    put("fleet.repos_in_table", str(len(table)), HS, "repositories (length)")
    put("fleet.partial", str(sum(not r["whole"] for r in table)), HS, "derived: repositories with whole_history false")
    for r in table:
        if not r["whole"]:
            slug = slug_of(r["repo"])
            put(f"fleet.{slug}.note", r["note"], HS, f"repositories[repo={r['repo']}].sample_note")
    ok = sorted(((r["repo"], (r.get("engines") or {}).get("git_conflicted_files") or 0) for r in s["repos"]
                 if r.get("status") == "ok"), key=lambda x: -x[1])
    top = ok[:2]
    put("fleet.conflict_top", " and ".join(r.split("/")[1] for r, _ in top), SS,
        "derived: two repositories with the most git_conflicted_files")
    put("fleet.conflict_top.share", pct(sum(c for _, c in top) / tot["git_conflicted_files"], 0), SS,
        "derived: their git_conflicted_files / total.git_conflicted_files")
    e_ = tot["engines_on_git_conflicted_files"]
    same = e_["mergiraf"]["clean"] > e_["weave"]["clean"] > e_["dibs"]["clean"]
    N["fleet.order_same"] = "yes" if same else "no"
    put("fleet.hot_fn_wholefile", str(sum(r["hot_fn"].endswith("#file:*") for r in table)), HS,
        "derived: repositories whose function.hottest[0].unit is a whole-file unit (ends in #file:*)")
    TABLES["fleet_dropped"] = [{"repo": r["repo"], "merges": str(r.get("merges_two_parent_in_history")), "reason": r.get("reason", "")}
                               for r in s["repos"] if r.get("status") == "dropped"]
    for r in TABLES["fleet_dropped"]:
        ROWS.append({"key": f"fleet.dropped.{r['repo']}", "value": r["merges"], "src": SS,
                     "field": f"repos[repo={r['repo']}].merges_two_parent_in_history"})
    hs = ROOT / "results/replay/fleet/sqlite__sqlite.json"
    if hs.exists():
        put("fleet.sqlite.manifest", "manifest and manifest.uuid", HS, "repositories[repo=sqlite/sqlite].file.hottest[0:2].unit")



ENGINES = ("git", "mergiraf", "weave", "dibs")


def file_commit(path: str) -> tuple[str, str, bool]:
    """The last commit that touched a file, its date, and whether the file has uncommitted changes."""
    h = git_out("log", "-1", "--format=%h", "--", path)
    when = git_out("log", "-1", "--format=%cI", "--", path)
    dirty = bool(git_out("status", "--porcelain", "--", path))
    return h, when, dirty


def do_fleet_conflicts() -> None:
    """The anatomy of real conflicts across the fleet: results/replay/fleet/conflicts.json.

    This file is still being extended while the fleet finishes. It is read at
    build time, and the paper states the commit it was read at.
    """
    C = "results/replay/fleet/conflicts.json"
    if not (ROOT / C).exists():
        N["conflicts.status"] = "in progress"
        TABLES["fleet_engines"] = []
        TABLES["fleet_share"] = []
        return
    d = load(C)
    N["conflicts.status"] = "returned"
    h, when, dirty = file_commit(C)
    put("conflicts.commit", h + (" (with uncommitted changes)" if dirty else ""), "git history",
        f"git log -1 -- {C}; git status --porcelain -- {C}")
    put("conflicts.commit_time", datetime.fromisoformat(when).astimezone(UTC).strftime("%Y-%m-%d %H:%M UTC"),
        "git history", f"git log -1 --format=%cI -- {C}")
    pl = d["pooled"]
    put("conflicts.repos", str(pl["repos"]), C, "pooled.repos")
    put("conflicts.repos_every", str(d["repos_every_merge"]), C, "repos_every_merge")
    put("conflicts.repos_sampled", str(len(d["repos_sampled"])), C, "repos_sampled (length)")
    put("conflicts.repos_sampled.names", ", ".join(r.split("/")[1] for r in d["repos_sampled"]), C, "repos_sampled")
    put("conflicts.basis", d["one_line_basis"], C, "one_line_basis")
    for k in ("merges_in_corpus", "merges_replayed", "both_changed_files", "files_replayed", "parsed_files",
              "real_conflicts", "real_conflicts_parsed", "real_conflicts_same_entity",
              "real_conflicts_different_entities", "real_conflicts_different_entities_dibs_clean",
              "same_entity_overlaps", "same_entity_overlaps_git_clean", "files_added_on_both_sides"):
        put(f"conflicts.{k}", comma(pl[k]), C, f"pooled.{k}")
    for k, v in pl["files_skipped"].items():
        put("conflicts.skip." + k.replace(" ", "_"), comma(v), C, f"pooled.files_skipped['{k}']")
    put("conflicts.parsed_share", pct(pl["real_conflicts_parsed"] / pl["real_conflicts"], 0), C,
        "pooled.real_conflicts_parsed / pooled.real_conflicts")
    put("conflicts.diff_dibs.pct", pct(pl["real_conflicts_different_entities_dibs_clean"]
                                       / pl["real_conflicts_different_entities"], 0), C,
        "pooled.real_conflicts_different_entities_dibs_clean / real_conflicts_different_entities")
    for key, fld in (("same", "share_of_parsed_conflicts_same_entity"),
                     ("cost", "share_of_same_entity_overlaps_git_merged_clean")):
        put(f"conflicts.{key}", pct(pl[fld]), C, f"pooled.{fld}")
        lo, hi = pl[fld + "_interval"]
        put(f"conflicts.{key}.lo", pct(lo), C, f"pooled.{fld}_interval[0]")
        put(f"conflicts.{key}.hi", pct(hi), C, f"pooled.{fld}_interval[1]")
    pis = d["pooled_including_samples"]
    put("conflicts.all.repos", str(pis["repos"]), C, "pooled_including_samples.repos")
    put("conflicts.all.same", pct(pis["share_of_parsed_conflicts_same_entity"]), C,
        "pooled_including_samples.share_of_parsed_conflicts_same_entity")
    put("conflicts.all.cost", pct(pis["share_of_same_entity_overlaps_git_merged_clean"]), C,
        "pooled_including_samples.share_of_same_entity_overlaps_git_merged_clean")
    import re as _re

    boot = next(r for r in d["rules"] if "resamples repositories" in r)
    put("conflicts.boot", _re.search(r"\(([\d,]+) replicates", boot).group(1), C, f"rules: '{boot[:60]}...'")

    # Four engines on every real conflict, and on the seeded sample of files git merged cleanly.
    rc = pl["engines_on_real_conflicts"]
    put("conflicts.eng.files", comma(rc["files"]), C, "pooled.engines_on_real_conflicts.files")
    ov = pl["engine_row_vs_real_conflicts"]
    put("conflicts.eng.in_real", comma(ov["in_both"]), C, "pooled.engine_row_vs_real_conflicts.in_both")
    put("conflicts.eng.row_only", comma(ov["engine_row_only"]), C, "pooled.engine_row_vs_real_conflicts.engine_row_only")
    put("conflicts.eng.real_only", comma(ov["real_conflicts_only"]), C, "pooled.engine_row_vs_real_conflicts.real_conflicts_only")
    partial = d.get("repos_partial_history", {})
    put("conflicts.partial", str(len(partial)), C, "repos_partial_history (length)")
    put("conflicts.partial.note", "; ".join(f"{k.split('/')[1]}: {v}" for k, v in partial.items()), C, "repos_partial_history")
    rows = []
    for e in ENGINES:
        x = rc["per_engine"][e]
        row = {"engine": e, "clean": x["clean"], "match": x["clean_ws_equal"], "differ": x["clean_differs"],
               "conflict": x["conflict"], "error": x["error"] + x["timeout"]}
        rows.append(row)
        base = f"pooled.engines_on_real_conflicts.per_engine.{e}"
        for k, fld in (("clean", "clean"), ("match", "clean_ws_equal"), ("differ", "clean_differs"),
                       ("conflict", "conflict"), ("error", "error + timeout")):
            put(f"conflicts.eng.{e}.{k}", comma(row[k]), C, f"{base}.{fld}")
        put(f"conflicts.eng.{e}.clean.pct", pct(x["clean"] / rc["files"]), C, f"{base}.clean / files")
        put(f"conflicts.eng.{e}.match.pct", pct(x["clean_ws_equal"] / rc["files"]), C, f"{base}.clean_ws_equal / files")
        put(f"conflicts.eng.{e}.differ.share", pct(x["clean_differs"] / x["clean"], 0) if x["clean"] else "n/a", C,
            f"{base}.clean_differs / clean")
    TABLES["fleet_engines"] = rows
    order = sorted(("mergiraf", "weave", "dibs"), key=lambda e: -rc["per_engine"][e]["clean"])
    put("conflicts.eng.order", ", ".join(order), C, "derived: engines by clean count on real conflicts, descending")
    gc = pl["engines_on_git_clean_sample"]
    put("conflicts.cleansample.files", comma(gc["files"]), C, "pooled.engines_on_git_clean_sample.files")
    for e in ENGINES:
        x = gc["per_engine"][e]
        put(f"conflicts.cleansample.{e}.conflict", comma(x["conflict"]), C,
            f"pooled.engines_on_git_clean_sample.per_engine.{e}.conflict")
        put(f"conflicts.cleansample.{e}.differ", comma(x["clean_differs"]), C,
            f"pooled.engines_on_git_clean_sample.per_engine.{e}.clean_differs")

    # Per repository, for the figure and the spread across codebases.
    share = []
    for r in d["per_repo"]:
        if not r.get("all_merges"):
            continue
        p_, s_ = r["real_conflicts_parsed"], r["real_conflicts_same_entity"]
        o_, g_ = r["same_entity_overlaps"], r["same_entity_overlaps_git_clean"]
        share.append({"repo": r["repo"], "parsed": p_, "same": s_, "overlaps": o_, "git_clean": g_})
    TABLES["fleet_share"] = share
    MIN = 20
    big = [x for x in share if x["parsed"] >= MIN]
    put("conflicts.min_parsed", str(MIN), C, "threshold chosen for the spread statement (parsed real conflicts)")
    put("conflicts.big.repos", str(len(big)), C, f"derived: per_repo (every merge) with real_conflicts_parsed >= {MIN}")
    vals = sorted(x["same"] / x["parsed"] for x in big)
    put("conflicts.big.min", pct(vals[0]), C, "derived: min over those of real_conflicts_same_entity / real_conflicts_parsed")
    put("conflicts.big.max", pct(vals[-1]), C, "derived: max of the same")
    put("conflicts.big.ge90", str(sum(v >= 0.9 for v in vals)), C, "derived: count of the same at or above 90%")
    lowest = min(big, key=lambda x: x["same"] / x["parsed"])
    put("conflicts.big.lowest", lowest["repo"], C, "derived: repository with the lowest share among those")
    cs = sorted(x["git_clean"] / x["overlaps"] for x in share if x["overlaps"] >= MIN)
    put("conflicts.cost.min", pct(cs[0]), C, f"derived: min over per_repo with same_entity_overlaps >= {MIN} of git_clean share")
    put("conflicts.cost.max", pct(cs[-1]), C, "derived: max of the same")
    top = sorted(share, key=lambda x: -x["parsed"])[:2]
    put("conflicts.top", " and ".join(x["repo"] for x in top), C, "derived: two repositories with most parsed real conflicts")
    put("conflicts.top.share", pct(sum(x["parsed"] for x in top) / pl["real_conflicts_parsed"], 0), C,
        "derived: their real_conflicts_parsed / pooled.real_conflicts_parsed")
    no_top = [x for x in share if x not in top]
    put("conflicts.no_top.same", pct(sum(x["same"] for x in no_top) / sum(x["parsed"] for x in no_top)), C,
        "derived: pooled share without those two repositories")


def do_replay() -> None:
    R = "results/replay/git.json"
    d = load(R)
    e = d["engines"]
    counts = d["provenance"]["corpus"]["summary"]["counts"]
    put("rep.git.records", comma(counts["records"]), R, "provenance.corpus.summary.counts.records")
    for eng, v in (e.get("versions") or {}).items():
        put(f"rep.version.{eng}", v, R, f"engines.versions.{eng}")
    put("rep.git.conflicted_merges", comma(counts["git_conflicted"]), R, "provenance.corpus.summary.counts.git_conflicted")
    put("rep.git.mainline", comma(counts["mainline"]), R, "provenance.corpus.summary.counts.mainline")
    put("rep.git.both_changed", comma(counts["with_both_changed"]), R, "provenance.corpus.summary.counts.with_both_changed")
    put("rep.git.octopus", comma(counts["octopus_skipped"]), R, "provenance.corpus.summary.counts.octopus_skipped")
    put("rep.git.multi_base", comma(counts["multi_base"]), R, "provenance.corpus.summary.counts.multi_base")
    put("rep.git.head", d["provenance"]["corpus"]["summary"]["head"][:12], R, "provenance.corpus.summary.head")
    put("rep.git.gitversion", d["provenance"]["corpus"]["summary"]["git_version"].split()[2], R,
        "provenance.corpus.summary.git_version")
    put("rep.files.total", comma(e["files_total"]), R, "engines.files_total")
    put("rep.files.replayed", comma(e["files_replayed"]), R, "engines.files_replayed")
    sk = e["files_skipped"]
    put("rep.files.skip.multibase", comma(sk["several merge bases"]), R, "engines.files_skipped['several merge bases']")
    put("rep.files.skip.deleted", comma(sk["deleted on one side"]), R, "engines.files_skipped['deleted on one side']")
    put("rep.files.skip.link", comma(sk["symbolic link or submodule"]), R, "engines.files_skipped['symbolic link or submodule']")
    put("rep.files.agree", comma(e["git_agrees_with_corpus"]), R, "engines.git_agrees_with_corpus")
    put("rep.files.disagree", comma(e["git_disagrees_with_corpus"]), R, "engines.git_disagrees_with_corpus")
    put("rep.clean_rate", pct(d["plan"]["clean_rate"], 0), R, "plan.clean_rate")
    put("rep.seed", str(d["plan"]["seed"]), R, "plan.seed")

    tab = []
    for scope in ("git_conflict", "git_clean_sample"):
        blk = e["common"][scope]
        put(f"rep.{scope}.files", comma(blk["files"]), R, f"engines.common.{scope}.files")
        for eng in ("git", "mergiraf", "weave", "dibs"):
            x = blk["per_engine"][eng]
            other = x["clean"] - x["clean_ws_equal"]
            row = {"scope": scope, "engine": eng, "clean": x["clean"], "match": x["clean_ws_equal"],
                   "differ": other, "conflict": x["conflict"], "error": x["error"] + x["timeout"]}
            tab.append(row)
            for k in ("clean", "match", "differ", "conflict", "error"):
                put(f"rep.{scope}.{eng}.{k}", comma(row[k]), R,
                    f"engines.common.{scope}.per_engine.{eng}." + {
                        "clean": "clean", "match": "clean_ws_equal", "differ": "clean minus clean_ws_equal",
                        "conflict": "conflict", "error": "error plus timeout"}[k])
            if scope == "git_conflict":
                put(f"rep.git_conflict.{eng}.clean.pct", pct(x["clean"] / blk["files"]), R,
                    f"engines.common.git_conflict.per_engine.{eng}.clean / files")
    TABLES["engines"] = tab
    vs = e["per_engine"]["dibs"]["vs_git"]
    put("rep.dibs.loss", str(vs["git_clean_this_conflict"]), R, "engines.per_engine.dibs.vs_git.git_clean_this_conflict")
    put("rep.dibs.win", str(vs["git_conflict_this_clean"]), R, "engines.per_engine.dibs.vs_git.git_conflict_this_clean")
    put("rep.dibs.ws_worse", str(vs["git_ws_equal_this_clean_ws_differs"]), R,
        "engines.per_engine.dibs.vs_git.git_ws_equal_this_clean_ws_differs")
    ov = e["entity_overlap"]
    put("rep.ov.conflict", comma(ov["git_conflict"]), R, "engines.entity_overlap.git_conflict")
    put("rep.ov.grammar", comma(ov["grammar_files"]), R, "engines.entity_overlap.grammar_files")
    put("rep.ov.overlap", comma(ov["overlap"]), R, "engines.entity_overlap.overlap")
    put("rep.ov.overlap_clean", comma(ov["git_clean_with_overlap"]), R, "engines.entity_overlap.git_clean_with_overlap")
    put("rep.ov.overlap_clean.pct", pct(ov["git_clean_with_overlap"] / ov["overlap"]), R,
        "engines.entity_overlap: git_clean_with_overlap / overlap")
    put("rep.ov.with", comma(ov["git_conflict_with_overlap"]), R, "engines.entity_overlap.git_conflict_with_overlap")
    put("rep.ov.with.pct", pct(ov["git_conflict_with_overlap"] / ov["git_conflict"]), R,
        "engines.entity_overlap: with_overlap / git_conflict")
    put("rep.ov.without", comma(ov["git_conflict_without_overlap"]), R, "engines.entity_overlap.git_conflict_without_overlap")
    put("rep.ov.without.dibs", comma(ov["git_conflict_without_overlap_dibs_clean"]), R,
        "engines.entity_overlap.git_conflict_without_overlap_dibs_clean")
    m = e["merges"]
    put("rep.m.conflicted", comma(m["complete_git_conflicted"]), R, "engines.merges.complete_git_conflicted")
    put("rep.m.dibs", comma(m["resolved_git_conflicted"]["dibs"]), R, "engines.merges.resolved_git_conflicted.dibs")
    put("rep.m.dibs.ws", comma(m["resolved_git_conflicted_ws_equal"]["dibs"]), R, "engines.merges.resolved_git_conflicted_ws_equal.dibs")
    put("rep.m.sub", comma(m["considered_git_conflicted"]["mergiraf"]), R, "engines.merges.considered_git_conflicted.mergiraf")
    for eng in ("mergiraf", "weave"):
        put(f"rep.m.{eng}", comma(m["resolved_git_conflicted"][eng]), R, f"engines.merges.resolved_git_conflicted.{eng}")
        put(f"rep.m.{eng}.ws", comma(m["resolved_git_conflicted_ws_equal"][eng]), R,
            f"engines.merges.resolved_git_conflicted_ws_equal.{eng}")
    for eng in ("git", "mergiraf", "weave", "dibs"):
        put(f"rep.ms.{eng}", f(e["per_engine"][eng]["time"]["median_ms"], 1), R, f"engines.per_engine.{eng}.time.median_ms")
    put("rep.ms.dibs.p99", comma(e["per_engine"]["dibs"]["time"]["p99_ms"]), R, "engines.per_engine.dibs.time.p99_ms")
    c = d["collide"]
    put("rep.whole_file", comma(c["files_whole_file_entity"]), R, "collide.files_whole_file_entity")
    put("rep.file_changes", comma(c["files_whole_file_entity"] + c["files_parsed_for_entities"]), R,
        "collide.files_whole_file_entity + collide.files_parsed_for_entities")
    s = c["sensitivity"]
    put("rep.sens.dropped", comma(s["dropped_topics"]), R, "collide.sensitivity.dropped_topics")
    for g in ("file", "function"):
        (p2,) = [x for x in s[g] if x["n"] == 2]
        put(f"rep.sens.{g}.q", pct(p2["p"]), R, f"collide.sensitivity.{g}[n=2].p")
    gcw = {w["n"]: w for w in c["git_conflict_windows"]}
    put("rep.gitwin.2", pct(gcw[2]["p"]), R, "collide.git_conflict_windows[n=2].p")
    put("rep.gitwin.8", pct(gcw[8]["p"]), R, "collide.git_conflict_windows[n=8].p")
    put("rep.boot.reps", comma(c["bootstrap"]["reps"]), R, "collide.bootstrap.reps")


# ---------------------------------------------------------------------------
# 4. Model checking (results/tla)
# ---------------------------------------------------------------------------


def do_tla() -> None:
    T = "results/tla/summary.json"
    t = load(T)
    put("tla.all_ok", "every configuration showed what it must" if t["all_as_expected"] else "NOT all as expected", T,
        "all_as_expected")
    put("tla.release", t["provenance"]["tla_tools_release"], T, "provenance.tla_tools_release")
    put("tla.count", str(len(t["configurations"])), T, "configurations (length)")
    import re

    rows = []
    for c in t["configurations"]:
        name = c["configuration"]
        cfgp = ROOT / "spec/tla/models" / f"{name}.cfg"
        cfg = cfgp.read_text()
        sha(cfgp)
        na = len(re.search(r"Agents\s*=\s*\{([^}]*)\}", cfg).group(1).split(","))
        ne = len(re.search(r"Entities\s*=\s*\{([^}]*)\}", cfg).group(1).split(","))
        ml = int(re.search(r"MaxLandings\s*=\s*(\d+)", cfg).group(1))
        world = f"{na}, {ne}, {ml}"
        ROWS.append({"key": f"tla.{name}.world", "value": world, "src": rel(cfgp),
                     "field": "count of Agents, count of Entities, MaxLandings"})
        must = "no error" if c["must_show"] == "ok" else c["must_show"].split(":", 1)[1] + " violated"
        showed = "no error" if c["result"] == "ok" else c.get("violated", c["result"]) + " violated"
        rows.append({"config": name, "must": must, "showed": showed, "world": world,
                     "distinct": comma(c["distinct_states"]), "depth": str(c["depth"]),
                     "trace": str(c.get("trace_states", ""))})
        ROWS.append({"key": f"tla.{name}.distinct", "value": comma(c["distinct_states"]), "src": T,
                     "field": f"configurations[{name}].distinct_states"})
        ROWS.append({"key": f"tla.{name}.depth", "value": str(c["depth"]), "src": T,
                     "field": f"configurations[{name}].depth"})
        if c.get("trace_states"):
            ROWS.append({"key": f"tla.{name}.trace", "value": str(c["trace_states"]), "src": T,
                         "field": f"configurations[{name}].trace_states"})
    TABLES["tla"] = rows
    worlds = [tuple(int(x) for x in r["world"].split(", ")) for r in rows]
    put("tla.max_agents", str(max(w[0] for w in worlds)), "spec/tla/models/*.cfg", "derived: max count of Agents")
    put("tla.max_entities", str(max(w[1] for w in worlds)), "spec/tla/models/*.cfg", "derived: max count of Entities")
    put("tla.max_landings", str(max(w[2] for w in worlds)), "spec/tla/models/*.cfg", "derived: max MaxLandings")
    by = {c["configuration"]: c for c in t["configurations"]}
    put("tla.Dibs.distinct", comma(by["Dibs"]["distinct_states"]), T, "configurations[Dibs].distinct_states")
    put("tla.NoHook.distinct", comma(by["NoHook"]["distinct_states"]), T, "configurations[NoHook].distinct_states")
    put("tla.unpinned.trace", str(by["Broken_UnpinnedLease"]["trace_states"]), T,
        "configurations[Broken_UnpinnedLease].trace_states")


# ---------------------------------------------------------------------------
# 5. Pre-registration and the live experiment (results/model/prereg.json, results/collide)
# ---------------------------------------------------------------------------


def git_out(*args: str) -> str:
    return subprocess.run(["git", "-C", str(ROOT), *args], check=True, capture_output=True, text=True).stdout.strip()


def do_prereg() -> None:
    P = "results/model/prereg.json"
    p = load(P)
    put("prereg.recorded", p["recorded_at"].replace("T", " ").replace("Z", " UTC"), P, "recorded_at")
    mn = p["model_numbers"]
    for sc in ("history", "hot_path"):
        for g in ("file", "function"):
            put(f"prereg.{sc}.{g}.q", pct(mn[sc][g]["pair_overlap_q"]), P, f"model_numbers.{sc}.{g}.pair_overlap_q")
            put(f"prereg.{sc}.{g}.units", str(mn[sc][g]["units"]), P, f"model_numbers.{sc}.{g}.units")
    import re as _re

    fa = next(a for a in p["assumptions"] if "lands one change" in a)
    m = _re.search(r"(\d+) files? and (\d+) functions?", fa)
    put("prereg.footprint.files", m.group(1), P, f"assumptions: '{fa}'")
    put("prereg.footprint.functions", m.group(2), P, f"assumptions: '{fa}'")
    preds = [{"metric": x["metric"], "direction": x["direction"], "against": x["counts_against"]} for x in p["predictions"]]
    TABLES["prereg"] = preds
    put("prereg.count", str(len(preds)), P, "predictions (length)")
    ts = p["experiment"]["team_sizes"]
    put("prereg.sizes", " and ".join(map(str, ts)), P, "experiment.team_sizes")
    commit = "b089ed5"
    full = git_out("rev-parse", commit)
    files = git_out("show", "--name-only", "--format=", commit).split()
    if files != ["results/model/prereg.json"]:
        raise SystemExit(f"{commit} does not touch prereg.json alone: {files}")
    put("prereg.commit", commit, "git history", f"git rev-parse {commit} = {full}")
    ct = datetime.fromtimestamp(int(git_out("show", "-s", "--format=%ct", commit)), UTC)
    put("prereg.commit_time", ct.strftime("%Y-%m-%d %H:%M UTC"), "git history", f"git show -s --format=%ct {commit}")


def do_collide() -> None:
    S = ROOT / "results/collide/summary.json"
    V = ROOT / "results/collide/vs_prereg.json"
    cells = []
    if S.exists():
        cells = [c for c in read_json(S).get("cells", []) if not c.get("simulated")]
    if not cells:
        N["collide.status"] = "in progress"
        TABLES["collide_cells"] = []
        TABLES["collide_verdicts"] = []
        return
    src = rel(S)
    N["collide.status"] = "partial"
    put("collide.cells", str(len(cells)), src, "cells (simulated left out)")
    arms = ("none", "claims", "gate", "both")
    cells.sort(key=lambda c: (c["agents"], c["seed"], arms.index(c["arm"])))
    rows = []
    for c in cells:
        spent = c.get("micro_usd_spent") or 0
        lo, hi = c["speedup_ci95"]
        rej = c.get("rejected_by_reason") or {}
        row = {
            "id": c["run_id"], "arm": c["arm"], "agents": str(c["agents"]), "seed": str(c["seed"]),
            "landed": f"{c['agents_with_work_on_trunk']} of {c['agents']}",
            "conflicts": str(c["conflicts"]), "stale": str(rej.get("stale", 0)),
            "rejected": str(c["rejected_landings"]),
            "denials": f"{c['claim_denials']} / {c['edits_blocked']}" if c["arm"] in ("claims", "both") else "n/a",
            "broken": str(c.get("trunk_broken", 0)),
            "wasted": pct(c["wasted_share"]),
            "blocked": f(c.get("blocked_ms_total", 0) / 1000, 0) + " s",
            "spent": usd(spent / 1e6),
            "wall": f(c["wall_ms"] / 1000, 0) + " s",
            "speedup": f"{c['speedup']:.2f} ({lo:.2f} to {hi:.2f})",
            "noise": f(c["noise_floor"], 2),
            "verdict": c["bench_verdict"],
            "aborted": "yes" if c.get("aborted") else "",
        }
        rows.append(row)
        for k, fld in (("landed", "agents_with_work_on_trunk of agents"), ("conflicts", "conflicts"),
                       ("stale", "rejected_by_reason.stale"), ("denials", "claim_denials / edits_blocked"),
                       ("broken", "trunk_broken"), ("wasted", "wasted_share"), ("blocked", "blocked_ms_total / 1000"),
                       ("spent", "micro_usd_spent / 1e6"), ("wall", "wall_ms / 1000"),
                       ("speedup", "speedup (speedup_ci95)"), ("noise", "noise_floor")):
            put(f"collide.{c['run_id']}.{k}", row[k], src, f"cells[run_id={c['run_id']}].{fld}")
    TABLES["collide_cells"] = rows
    by = {(c["arm"], c["agents"], c["seed"]): c for c in cells}
    put("collide.seeds4", str(len({c["seed"] for c in cells if c["agents"] == 4})), src, "distinct seeds at agents=4")
    put("collide.seeds8", str(len({c["seed"] for c in cells if c["agents"] == 8})), src, "distinct seeds at agents=8")
    put("collide.model", cells[0]["model"].capitalize(), src, "cells[].model")
    put("collide.budget_min", str(cells[0]["budget_s"] // 60), src, "cells[].budget_s / 60")
    put("collide.claude_version", cells[0]["claude_version"].split()[0], src, "cells[].claude_version")
    put("collide.all_tests_ok", "yes" if all(c["final_build_ok"] and c["final_tests_ok"] for c in cells) else "no", src,
        "derived: every cell final_build_ok and final_tests_ok")
    put("collide.broken_total", str(sum(c.get("trunk_broken", 0) for c in cells)), src, "derived: sum of trunk_broken")
    put("collide.no_speedup", "yes" if all(c["bench_verdict"].startswith("no difference") for c in cells) else "no",
        src, "derived: every bench_verdict starts 'no difference'")
    put("collide.noise.min", f(min(c["noise_floor"] for c in cells), 2), src, "derived: min noise_floor")
    put("collide.noise.max", f(max(c["noise_floor"] for c in cells), 2), src, "derived: max noise_floor")
    put("collide.busy", str(sum(bool(c.get("machine_busy")) for c in cells)), src, "derived: cells with machine_busy")
    put("collide.killed", str(sum(len(c.get("killed_at_budget") or []) for c in cells)), src,
        "derived: sum over cells of len(killed_at_budget)")
    def slower(a: str, b: str) -> tuple[int, int]:
        ks = [(n, sd) for (arm, n, sd) in by if arm == b and (a, n, sd) in by]
        return sum(by[(a, n, sd)]["wall_ms"] > by[(b, n, sd)]["wall_ms"] for n, sd in ks), len(ks)

    for a, b in (("claims", "none"), ("both", "gate"), ("gate", "none")):
        k, tot = slower(a, b)
        put(f"collide.slower.{a}.{b}", str(k), src,
            f"derived: (N, seed) pairs where the {a} cell's wall_ms exceeds the {b} cell's")
        put(f"collide.slower.{a}.{b}.of", str(tot), src, f"derived: (N, seed) pairs with both a {a} and a {b} cell")
    n8 = {a: by[(a, 8, 1)] for a in arms}
    for a in arms:
        put(f"collide.n8.{a}.wasted", pct(n8[a]["wasted_share"]), src, f"cells[run_id={a}-n8-sonnet-s1].wasted_share")
        put(f"collide.n8.{a}.landed", str(n8[a]["agents_with_work_on_trunk"]), src,
            f"cells[run_id={a}-n8-sonnet-s1].agents_with_work_on_trunk")
        put(f"collide.n8.{a}.conflicts", str(n8[a]["conflicts"]), src, f"cells[run_id={a}-n8-sonnet-s1].conflicts")
        put(f"collide.n8.{a}.wall", f(n8[a]["wall_ms"] / 1000, 0), src, f"cells[run_id={a}-n8-sonnet-s1].wall_ms / 1000")
        put(f"collide.n8.{a}.blocked", f(n8[a]["blocked_ms_total"] / 1000, 0), src,
            f"cells[run_id={a}-n8-sonnet-s1].blocked_ms_total / 1000")
        for sd in (1, 2):
            put(f"collide.n4s{sd}.{a}.wasted", pct(by[(a, 4, sd)]["wasted_share"]), src,
                f"cells[run_id={a}-n4-sonnet-s{sd}].wasted_share")
    put("collide.n8.gate.stale", str(n8["gate"]["rejected_by_reason"].get("stale", 0)), src,
        "cells[run_id=gate-n8-sonnet-s1].rejected_by_reason.stale")
    put("collide.n8.none.lost", str(n8["none"]["agents"] - n8["none"]["agents_with_work_on_trunk"]), src,
        "cells[run_id=none-n8-sonnet-s1]: agents minus agents_with_work_on_trunk")
    TABLES["collide_wasted"] = [{"arm": c["arm"], "agents": c["agents"], "seed": c["seed"], "wasted": c["wasted_share"]}
                                for c in cells]

    # The none and claims merges replayed with Git's line merge (the merge-driver confound).
    L = ROOT / "results/collide/line_merge_replay.json"
    if L.exists():
        lm = read_json(L)
        lsrc = rel(L)
        meas = sum(x["measured_conflicts"] for x in lm["cells"])
        line = sum(x["line_merge_conflicts"] for x in lm["cells"])
        same = all(x["measured_conflicts"] == x["line_merge_conflicts"] and x["entity_replay_matches_measured"]
                   for x in lm["cells"])
        put("collide.lm.cells", str(len(lm["cells"])), lsrc, "cells (length)")
        put("collide.lm.measured", str(meas), lsrc, "sum of cells[].measured_conflicts")
        put("collide.lm.line", str(line), lsrc, "sum of cells[].line_merge_conflicts")
        put("collide.lm.same", "yes" if same else "no", lsrc,
            "derived: every cell line_merge_conflicts == measured_conflicts and entity_replay_matches_measured")

    # Which build ran, and the fix it predates (stated in the README and in prereg_run2.json).
    import re as _re

    R = ROOT / "results/collide/README.md"
    text = R.read_text()
    sha(R)
    m = _re.search(r"built\s+(\d{4}-\d\d-\d\d [\d:]+ PT) from commit\s+`([0-9a-f]{7,})`", text)
    put("collide.build.commit", m.group(2), rel(R), "'Which build ran': dibs built from commit")
    put("collide.build.time", m.group(1), rel(R), "'Which build ran': built at")
    m = _re.search(r"Commit `([0-9a-f]{7,})` \(\"([^\"]+?)\s*(?:\.\.\.)?\", ([\d:]+ PT)\)", text)
    put("collide.fix.commit", m.group(1), rel(R), "'Which build ran': commit not in any cell")
    put("collide.fix.time", m.group(3), rel(R), "'Which build ran': its time")
    P2 = ROOT / "results/collide/prereg_run2.json"
    if P2.exists():
        p2 = read_json(P2)
        prod = p2["changes_since_run_1"]["product"]
        if not any(x["commit"] == N["collide.fix.commit"] for x in prod):
            raise SystemExit("prereg_run2.json does not list the fix the README names")
        put("collide.run2.fixes", str(len(prod)), rel(P2), "changes_since_run_1.product (length)")
        put("collide.run2.recorded", p2["recorded_at"].replace("T", " ").replace("Z", " UTC")[:16] + " UTC",
            rel(P2), "recorded_at")
        put("collide.run2.seeds", str(len(p2["design"]["seeds"])), rel(P2), "design.seeds (length)")
        big = next(x for x in prod if "response too big" in x["what"])
        put("collide.toobig.commit", big["commit"], rel(P2), "changes_since_run_1.product[what contains 'response too big']")

    verdicts = []
    if V.exists():
        v = read_json(V)
        vsrc = rel(V)
        for x in v.get("predictions", []):
            verdicts.append({"metric": x["metric"], "verdict": x["verdict"]})
            ROWS.append({"key": f"collide.verdict.{x['metric']}", "value": x["verdict"], "src": vsrc,
                         "field": f"predictions[metric={x['metric']}].verdict"})
        sizes = v.get("team_sizes_run", [])
        put("collide.sizes", " and ".join(map(str, sizes)) if sizes else "none", vsrc, "team_sizes_run")
        for k in ("held", "failed", "inconclusive"):
            put(f"collide.v.{k}", str(v["summary"].get(k, 0)), vsrc, f"summary.{k}")
        put("collide.v.total", str(len(v["predictions"])), vsrc, "predictions (length)")
        if set(sizes) >= {4, 8} and not any(r["aborted"] for r in rows):
            N["collide.status"] = "done"
    TABLES["collide_verdicts"] = verdicts


# ---------------------------------------------------------------------------
# 6. Numbers copied from published sources (not from a result file)
# ---------------------------------------------------------------------------

STATIC = [
    ("ext.git.files", "15", "Replit Frontier, 'Throwing Headcount at the Problem' (2026-11-19)",
     "'all workloads shared the same 15 files'"),
    ("ext.cursor.from", "Twenty", "Cursor, 'Scaling long-running autonomous coding' (2026-01-14)", "quoted sentence"),
    ("ext.mieczkowski.max", "five", "arXiv 2603.12229 v2, https://arxiv.org/abs/2603.12229", "teams of 1 to 5 agents"),
    ("ext.cork.max", "16", "Cork, Study 7 (2026-10-16), https://corkcli.com/benchmarks/study-7-scaling-to-sixteen-agents",
     "1, 2, 4, 8 and 16 agents"),
    ("prereg.push_time", "2026-12-10 09:42 UTC", "GitHub repository activity API, KarthikSubramanian07/Dibs",
     "push event 19ad4a1, whose range contains b089ed5; read 2026-12-10"),
]


def do_collide_repeat(key: str, table: str) -> None:
    """A repeated run: every arm at each team size, as means with the range over seeds."""
    S = ROOT / f"results/collide/{key}/summary.json"
    TABLES[table] = []
    if not S.exists():
        N[key + ".status"] = "in progress"
        return
    doc = read_json(S)
    by = doc.get("by_arm_and_n") or {}
    if not by:
        N[key + ".status"] = "in progress"
        return
    src = rel(S)
    N[key + ".status"] = "done"
    put(key + ".verdict", str(doc.get("verdict")), src, "verdict")
    put(key + ".cells", str(len(doc.get("cells_used") or [])), src, "cells_used (length)")
    put(key + ".left_out", str(len(doc.get("cells_left_out") or [])), src, "cells_left_out (length)")
    put(key + ".recorded", str(doc.get("prereg_recorded_at", "")).replace("T", " ").replace("Z", "")[:16] + " UTC", src, "prereg_recorded_at")
    names = {"none": "none", "claims": "claims", "gate": "gate", "both": "both"}
    sizes = sorted({int(k.split("N=")[1]) for k in by})
    put(key + ".sizes", " and ".join(map(str, sizes)), src, "by_arm_and_n (keys)")
    whole = lambda x: pct(x, 0)
    spread = lambda v, fmt: f"{fmt(v['mean'])} ({fmt(v['min'])} to {fmt(v['max'])})"
    runs = set()
    speed = []
    for n in sizes:
        for arm in names:
            v = by.get(f"{arm} N={n}")
            if not v:
                continue
            runs.add(len(v["cells"]))
            speed.append(v["speedup"]["mean"])
            field = f"by_arm_and_n.{arm} N={n}"
            put(f"{key}.n{n}.{arm}.wasted", whole(v["wasted_share"]["mean"]), src, field + ".wasted_share.mean")
            put(f"{key}.n{n}.{arm}.wasted.min", whole(v["wasted_share"]["min"]), src, field + ".wasted_share.min")
            put(f"{key}.n{n}.{arm}.wasted.max", whole(v["wasted_share"]["max"]), src, field + ".wasted_share.max")
            TABLES[table].append({
                "arm": names[arm], "agents": str(n), "runs": str(len(v["cells"])),
                "wasted": spread(v["wasted_share"], whole),
                "per_change": spread(v["usd_per_landed_change"], lambda x: f"${x:.2f}"),
                "landed": f(v["landed_changes"]["mean"], 1),
                "blocked": spread(v["blocked_share"], lambda x: pct(x, 1)),
                "speedup": f(v["speedup"]["mean"], 2) + "x",
            })
    put(key + ".runs", " or ".join(str(r) for r in sorted(runs)), src, "by_arm_and_n.*.cells (length)")
    put(key + ".speedup.min", f(min(speed), 2), src, "by_arm_and_n.*.speedup.mean (min)")
    put(key + ".speedup.max", f(max(speed), 2), src, "by_arm_and_n.*.speedup.mean (max)")
    top = sizes[-1]
    on, off = by.get(f"both N={top}"), by.get(f"none N={top}")
    apart = bool(on and off and on["wasted_share"]["max"] < off["wasted_share"]["min"])
    put(key + ".top", str(top), src, "by_arm_and_n (largest N)")
    put(key + ".apart", "yes" if apart else "no", src, f"derived: both N={top} wasted_share.max < none N={top} wasted_share.min")
    g, nn = by.get(f"gate N={top}"), by.get(f"none N={top}")
    put(key + ".gate_no_better", "yes" if g and nn and g["wasted_share"]["mean"] >= nn["wasted_share"]["mean"] - 0.02 else "no", src,
        f"derived: gate N={top} wasted_share.mean within 2 points of, or above, none")


def do_collide2() -> None:
    do_collide_repeat("run2", "collide2_arms")


def do_collide3() -> None:
    """Run 3: the same design at sixteen agents."""
    do_collide_repeat("run3", "collide3_arms")


def do_protocol() -> None:
    import re as _re

    Pp = "docs/PROTOCOL.md"
    text = (ROOT / Pp).read_text()
    sha(ROOT / Pp)
    put("proto.lease_s", _re.search(r"default lease is (\d+) seconds", text).group(1), Pp, "section 4: 'The default lease is 120 seconds'")
    put("proto.suggestions", _re.search(r"up to (\w+)\s+unclaimed entities", text).group(1), Pp, "section 4: 'up to five unclaimed entities nearby'")


def do_bench() -> None:
    B = "experiments/bench/README.md"
    text = (ROOT / B).read_text()
    sha(ROOT / B)
    import re as _re

    m = _re.search(r"fewer than (\w+) logical CPUs, and the runner has\s+(\w+)", text)
    put("bench.cpus_needed", m.group(1), B, "'refuses to start on a Docker host with fewer than eight logical CPUs'")
    put("bench.cpus_runner", m.group(2), B, "'and the runner has four'")
    if "claimable: false" not in text and "claimable:false" not in text:
        raise SystemExit("bench README no longer says claimable: false")
    N["bench.claimable"] = "false"


def do_tasksurface() -> None:
    P = ROOT / "results/tasksurface/prereg.json"
    S = ROOT / "results/tasksurface/summary.json"
    N["ts.status"] = "in progress"
    TABLES["tasksurface"] = []
    if P.exists():
        pr = read_json(P)
        N["ts.prereg"] = "committed"
        rec = pr.get("recorded_at")
        if rec:
            put("ts.prereg.recorded", rec.replace("T", " ").replace("Z", " UTC"), rel(P), "recorded_at")
    if not S.exists():
        return
    sm = read_json(S)
    src = rel(S)
    verdict = sm.get("verdict")
    if not isinstance(verdict, str) or "tasks" not in sm:
        N["ts.status"] = "results present, not yet read into the paper"
        return
    put("ts.verdict", verdict, src, "verdict")
    N["ts.status"] = "done"
    names = {"numpy": "NumPy", "sqlite": "SQLite", "sqlglot": "SQLGlot", "git": "Git"}
    pred = sm["prediction"]
    put("ts.predicted", ", ".join(names[t] for t in pred["order_by_effective_independent_workloads"]), src,
        "prediction.order_by_effective_independent_workloads")
    put("ts.pred.commit", pred["commit"], src, "prediction.commit")
    put("ts.pred.recorded", pred["recorded_at"].replace("T", " ").replace("Z", " UTC")[:16] + " UTC", src,
        "prediction.recorded_at")
    obs = sm["observed_orders"]
    put("ts.observed", ", ".join(names[t] for t in obs["n_eff_jaccard"]), src, "observed_orders.n_eff_jaccard")
    put("ts.observed.headcount", ", ".join(names[t] for t in obs["headcount_50"]), src, "observed_orders.headcount_50")
    rc = sm["rank_correlations"]
    for k, key in (("n_eff_jaccard", "neff"), ("headcount_50", "headcount"), ("surface_functions", "size")):
        put(f"ts.rho.{key}", f"{rc[k]['spearman_vs_claude_speedup_ratio_32']:.1f}", src,
            f"rank_correlations.{k}.spearman_vs_claude_speedup_ratio_32")
    rows = []
    csv_rows = {(r["task"], r["model_key"], r["agents"]): r for r in TABLES["published"]}
    for t in sm["tasks"]:
        nm = t["name"]
        ac = t.get("after_correction") or {}
        pub = csv_rows.get((nm, "opus", 32))
        if pub and abs(pub["median_speedup_x"] - t["published_speedup_32"]) > 0.005:
            raise SystemExit(f"tasksurface published speedup for {nm} disagrees with {CSV}")
        row = {
            "task": names[nm],
            "functions": comma(t["surface_functions"]),
            "functions_c": comma(ac.get("surface_functions", t["surface_functions"])),
            "workloads": str(t["workloads"]),
            "neff": f(t["effective_workloads"], 3),
            "neff_c": f(ac.get("n_eff_jaccard", t["effective_workloads"]), 3),
            "h50": str(t["headcount_50"]),
            "h50_c": str(ac.get("headcount_50", t["headcount_50"])),
            "speedup": f(t["published_speedup_32"], 2) + "x",
        }
        rows.append(row)
        base = f"tasks[name={nm}]"
        for k, fld in (("functions", "surface_functions"), ("functions_c", "after_correction.surface_functions"),
                       ("workloads", "workloads"), ("neff", "effective_workloads"),
                       ("neff_c", "after_correction.n_eff_jaccard"), ("h50", "headcount_50"),
                       ("h50_c", "after_correction.headcount_50"), ("speedup", "published_speedup_32")):
            put(f"ts.{nm}.{k}", row[k], src, f"{base}.{fld}")
    TABLES["tasksurface"] = rows
    dv = sm["dynamic_validation"]
    by = {t["name"]: t for t in sm["tasks"]}
    put("ts.sqlglot.runtime", f(dv["sqlglot"]["n_eff_jaccard"], 2), src, "dynamic_validation.sqlglot.n_eff_jaccard")
    put("ts.sqlglot.static", f(by["sqlglot"]["effective_workloads"], 2), src, "tasks[name=sqlglot].effective_workloads")
    put("ts.git.runtime", f(dv["git"]["n_eff_jaccard"], 2), src, "dynamic_validation.git.n_eff_jaccard")
    rec = dv["git"]["recall_of_static"].values()
    put("ts.git.recall.min", f(min(rec), 2), src, "min of dynamic_validation.git.recall_of_static")
    import re as _re

    m = _re.search(r"exact match (\d+/\d+)", sm["chance"])
    put("ts.chance.exact", m.group(1), src, "chance: 'exact match 1/24'")
    put("ts.dropped.numpy", comma(sm["correction_after_run"]["dropped_units"]["numpy"]), src,
        "correction_after_run.dropped_units.numpy")
    put("ts.verdict.corrected", sm["correction_after_run"]["verdict_after_correction"], src,
        "correction_after_run.verdict_after_correction")


def do_static() -> None:
    for key, value, src, field in STATIC:
        put(key, value, src, field)


# ---------------------------------------------------------------------------
# 7. Figures
# ---------------------------------------------------------------------------

ACCENT = "#d9480f"
INK = "#111111"
GREY = "#8a8a8a"
LIGHT = "#cfcfcf"


def figures(rows: list[dict]) -> None:
    import matplotlib

    matplotlib.use("svg")
    import matplotlib.pyplot as plt
    from matplotlib import font_manager

    # Inter if this machine has it (the paper's sans face), else matplotlib's default.
    for d in (Path.home() / "Library/Fonts", Path("/Library/Fonts"), Path.home() / ".local/share/fonts",
              Path("/usr/share/fonts")):
        for fp in sorted(d.glob("**/Inter-*.ttf")) if d.exists() else []:
            font_manager.fontManager.addfont(str(fp))
    have_inter = any(f.name == "Inter" for f in font_manager.fontManager.ttflist)

    plt.rcParams.update({
        "font.family": "Inter" if have_inter else "DejaVu Sans", "font.size": 7.5, "axes.linewidth": 0.6,
        "axes.edgecolor": INK, "axes.labelcolor": INK, "xtick.color": INK, "ytick.color": INK,
        "xtick.major.width": 0.6, "ytick.major.width": 0.6, "xtick.major.size": 2.5, "ytick.major.size": 2.5,
        "axes.spines.top": False, "axes.spines.right": False, "legend.frameon": False,
        "svg.fonttype": "none", "svg.hashsalt": "dibs-paper", "lines.linewidth": 1.1,
    })
    W = 3.3

    # Figure 1: published curves, NumPy and Git, Opus in the accent.
    fig, axes = plt.subplots(1, 2, figsize=(W, 1.75), constrained_layout=True)
    names = {}
    for ax, task, title in ((axes[0], "numpy", "NumPy"), (axes[1], "git", "Git")):
        for model in ("sonnet", "astra62", "sol61", "astra6", "luna", "opus"):
            pts = sorted((r["agents"], r["median_speedup_x"], r["model"]) for r in rows
                         if r["task"] == task and r["model_key"] == model)
            xs, ys = [p[0] for p in pts], [p[1] for p in pts]
            names[model] = pts[0][2]
            op = model == "opus"
            ax.plot(xs, ys, color=ACCENT if op else GREY, lw=1.6 if op else 0.8,
                    marker="o", ms=2.6 if op else 1.8, zorder=3 if op else 2, alpha=1 if op else 0.85)
        ax.set_xticks([1, 8, 16, 32])
        ax.set_title(title, fontsize=8, loc="left", color=INK)
        ax.set_xlabel("agents")
    axes[0].set_ylabel("median speedup (x)")
    fig.savefig(BUILD / "fig_published.svg")
    plt.close(fig)

    # Figure 2: measured window collision on git.git vs the independent-pairs closed form.
    fig, ax = plt.subplots(figsize=(W, 1.95), constrained_layout=True)
    import numpy as np

    for g, color, label in (("file", INK, "file"), ("function", ACCENT, "function")):
        w = TABLES["git_windows"][g]
        xs = [p["n"] for p in w]
        ax.errorbar(xs, [p["p"] for p in w], yerr=[[p["p"] - p["lo"] for p in w], [p["hi"] - p["p"] for p in w]],
                    color=color, marker="o", ms=2.6, lw=1.1, capsize=1.5, label=f"{label}, measured windows")
        q = TABLES["git_q"][g]
        nn = np.arange(2, 33)
        ax.plot(nn, 1 - (1 - q) ** (nn * (nn - 1) / 2), color=color, lw=0.8, ls=(0, (3, 2)),
                label=f"{label}, closed form from q")
    ax.axhline(0.5, color=LIGHT, lw=0.6, zorder=0)
    ax.set_xscale("log", base=2)
    ax.set_xticks([2, 4, 8, 16, 32])
    ax.set_xticklabels(["2", "4", "8", "16", "32"])
    ax.set_xlabel("topics in flight (consecutive on the mainline)")
    ax.set_ylabel("P(some pair shares a unit)")
    ax.set_ylim(0, 1.02)
    ax.legend(fontsize=6, loc="lower right", handlelength=2.2)
    fig.savefig(BUILD / "fig_windows.svg")
    plt.close(fig)

    from matplotlib.patches import Patch

    # Figure 3: four engines on every real conflict of the fleet (falls back to Git's own replay).
    fleet = bool(TABLES.get("fleet_engines"))
    tab = TABLES["fleet_engines"] if fleet else [r for r in TABLES["engines"] if r["scope"] == "git_conflict"]
    fig, ax = plt.subplots(figsize=(W, 1.45), constrained_layout=True)
    total = tab[0]["clean"] + tab[0]["conflict"] + tab[0]["error"]
    order = ["git", "dibs", "weave", "mergiraf"]
    label = {"git": "git", "dibs": "Dibs", "weave": "weave", "mergiraf": "Mergiraf"}
    for i, eng in enumerate(order):
        r = next(x for x in tab if x["engine"] == eng)
        left = 0
        for k, color in (("match", ACCENT), ("differ", GREY), ("conflict", LIGHT), ("error", INK)):
            v = r[k] / total
            ax.barh(i, v, left=left, color=color, height=0.62, edgecolor="white", linewidth=0.4)
            left += v
    ax.set_yticks(range(len(order)))
    ax.set_yticklabels([label[e] for e in order])
    ax.invert_yaxis()
    ax.set_xlim(0, 1)
    ax.set_xticks([0, 0.25, 0.5, 0.75, 1])
    ax.set_xticklabels(["0", "25%", "50%", "75%", "100%"])
    ax.set_xlabel("share of the files git could not merge")
    ax.legend(handles=[Patch(color=ACCENT, label="clean, matches commit"), Patch(color=GREY, label="clean, differs"),
                       Patch(color=LIGHT, label="conflict")],
              fontsize=5.8, ncol=3, loc="lower center", bbox_to_anchor=(0.45, 1.0), handlelength=1.0,
              columnspacing=0.8)
    fig.savefig(BUILD / "fig_engines.svg")
    plt.close(fig)

    # Figure 4: per repository, the share of real conflicts inside one entity, and the cost side.
    share = TABLES.get("fleet_share") or []
    if share:
        MIN = int(N["conflicts.min_parsed"])
        rows_ = (
            ("conflicts.same", [(x["same"] / x["parsed"], x["parsed"]) for x in share if x["parsed"] >= MIN],
             "real conflicts where both sides changed one entity"),
            ("conflicts.cost", [(x["git_clean"] / x["overlaps"], x["overlaps"]) for x in share if x["overlaps"] >= MIN],
             "same-entity overlaps Git merged cleanly anyway"),
        )
        fig, ax = plt.subplots(figsize=(W, 1.75), constrained_layout=True)
        rng = np.random.default_rng(20261210)
        for i, (key, pts, title) in enumerate(rows_):
            y0 = i * 1.0
            xs = np.array([p[0] for p in pts])
            sz = np.array([p[1] for p in pts], dtype=float)
            ys = y0 + rng.uniform(-0.17, 0.17, len(xs))
            ax.scatter(xs, ys, s=2 + 22 * np.sqrt(sz / sz.max()), color=GREY, alpha=0.5, lw=0, zorder=2)
            val = float(N[key].rstrip("%")) / 100
            lo = float(N[key + ".lo"].rstrip("%")) / 100
            hi = float(N[key + ".hi"].rstrip("%")) / 100
            yb = y0 + 0.27
            ax.plot([lo, hi], [yb, yb], color=ACCENT, lw=2.2, solid_capstyle="butt", zorder=3)
            ax.plot([val], [yb], marker="|", ms=7, mew=1.5, color=ACCENT, zorder=4)
            ax.text(0.3, y0 - 0.3, title, fontsize=6.4, color=INK, va="bottom", ha="left")
        ax.set_yticks([])
        ax.spines["left"].set_visible(False)
        ax.set_ylim(1.4, -0.45)
        ax.set_xlim(0.3, 1.01)
        ax.set_xticks([0.4, 0.6, 0.8, 1.0])
        ax.set_xticklabels(["40%", "60%", "80%", "100%"])
        ax.set_xlabel("share: per repository (grey), pooled with 95% interval (color)")
        fig.savefig(BUILD / "fig_fleet_share.svg")
        plt.close(fig)

    # Figure 5: headcount at even odds, file and function grain, every repository.
    cap_ = TABLES.get("capacity") or []
    if cap_:
        fig, ax = plt.subplots(figsize=(W, 1.35), constrained_layout=True)
        vals = sorted({int(r["n50_file"]) for r in cap_} | {int(r["n50_fn"]) for r in cap_})
        xs = np.arange(min(vals), max(vals) + 1)
        for off, key, color, lab in ((-0.19, "n50_file", INK, "by file"), (0.19, "n50_fn", ACCENT, "by function")):
            cnt = [sum(int(r[key]) == x for r in cap_) for x in xs]
            ax.bar(xs + off, cnt, width=0.36, color=color, label=lab)
        ax.set_xticks(xs)
        ax.set_xlabel("headcount at 50% (agents)")
        ax.set_ylabel("repositories")
        ax.legend(fontsize=6.2, loc="upper right")
        fig.savefig(BUILD / "fig_fleet_headcount.svg")
        plt.close(fig)

    # Figure 6: wasted share of spend in every live cell.
    cw = TABLES.get("collide_wasted") or []
    if cw:
        fig, ax = plt.subplots(figsize=(W, 1.5), constrained_layout=True)
        arms = ["none", "claims", "gate", "both"]
        for j, (n, color, mk) in enumerate(((4, GREY, "o"), (8, ACCENT, "D"))):
            for i, a in enumerate(arms):
                pts = [c for c in cw if c["arm"] == a and c["agents"] == n]
                for c in pts:
                    ax.plot(i + (-0.14 if j == 0 else 0.14), c["wasted"], marker=mk, ms=3.6 if n == 8 else 3.2,
                            color=color, ls="none", zorder=3,
                            mfc=color if (n == 8 or c["seed"] == 1) else "white", mew=0.9)
        ax.set_xticks(range(len(arms)))
        ax.set_xticklabels(arms)
        ax.set_ylim(-0.03, 0.62)
        ax.set_yticks([0, 0.2, 0.4, 0.6])
        ax.set_yticklabels(["0", "20%", "40%", "60%"])
        ax.set_ylabel("wasted share of spend")
        from matplotlib.lines import Line2D

        ax.legend(handles=[Line2D([], [], marker="o", color=GREY, ls="none", ms=3.2, label="4 agents, seed 1"),
                           Line2D([], [], marker="o", color=GREY, mfc="white", ls="none", ms=3.2, label="4 agents, seed 2"),
                           Line2D([], [], marker="D", color=ACCENT, ls="none", ms=3.6, label="8 agents, seed 1")],
                  fontsize=6, loc="upper right", handletextpad=0.3)
        fig.savefig(BUILD / "fig_collide.svg")
        plt.close(fig)


# ---------------------------------------------------------------------------
# 8. Write
# ---------------------------------------------------------------------------


def write() -> None:
    BUILD.mkdir(parents=True, exist_ok=True)
    head = git_out("rev-parse", "--short", "HEAD")
    N["build.commit"] = head
    N["build.date"] = datetime.now(UTC).strftime("%Y-%m-%d")
    doc = {"numbers": N, "tables": TABLES}
    (BUILD / "numbers.json").write_text(json.dumps(doc, indent=1, sort_keys=True) + "\n")

    L = [
        "# Sources of every number in the paper",
        "",
        "Generated by `docs/paper/make_inputs.py`. Do not edit by hand: run `docs/paper/build.sh`.",
        "",
        f"Built from commit `{head}` of this repository. Each number below is printed in",
        "`paper.pdf` exactly as shown in the value column; `paper.typ` reads it from",
        "`build/numbers.json` by its key. \"derived\" in the field column means the value",
        "is computed at build time from the named file by the formula given (for capacity,",
        "by `model/dibs_model/capacity.py`, the same code that writes `results/model/capacity.json`).",
        "",
        "## Files read",
        "",
        "| File | SHA-256 at build time |",
        "| --- | --- |",
    ]
    for k in sorted(_HASH):
        L.append(f"| `{k}` | `{_HASH[k][:16]}` |")
    L += ["", "## Numbers", "", "| Key | Value | Source | Field |", "| --- | --- | --- | --- |"]
    for r in ROWS:
        v = r["value"].replace("|", "\\|")
        L.append(f"| `{r['key']}` | {v} | `{r['src']}` | {r['field']} |")
    L += ["", "## Pending results", ""]
    for k in ("fleet.status", "conflicts.status", "collide.status", "ts.status"):
        L.append(f"- `{k}`: {N[k]}")
    L.append("")
    (PAPER / "SOURCES.md").write_text("\n".join(L))


def main() -> None:
    BUILD.mkdir(parents=True, exist_ok=True)
    rows = published()
    do_published(rows)
    do_model()
    do_capacity()
    do_fleet_conflicts()
    do_replay()
    do_tla()
    do_prereg()
    do_collide()
    do_collide2()
    do_collide3()
    do_static()
    do_bench()
    do_protocol()
    do_tasksurface()
    figures(rows)
    write()
    print(f"{len(ROWS)} numbers, fleet {N['fleet.status']}, live experiment {N['collide.status']}, "
          f"task surface {N['ts.status']}")


if __name__ == "__main__":
    main()
