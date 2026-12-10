"""Read the result files of this repository and write everything the paper needs.

Outputs, all under docs/paper/:

- build/numbers.json   every number the paper prints, as display strings, plus tables
- build/fig_*.svg      the figures
- SOURCES.md           one row per number: key, value, file, field, and the file's SHA-256

The paper (paper.typ) reads build/numbers.json and nothing else for its numbers,
so a number cannot appear in the PDF without a row in SOURCES.md. A result that
is not on disk yet (the live experiment, the replay fleet) is reported as
"in progress" and contributes no number.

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


def load(path: str) -> dict:
    p = ROOT / path
    sha(p)
    return json.loads(p.read_text())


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
        comp.append({"law": names[k], "params": str(c["params"]), "rss": f(c["rss_log"], 3),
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
        slug = r["repo"].split("/")[1]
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
    sampled = [((r.get("engines") or {}).get("sample") or {}).get("sampled") or 0 for r in s["repos"]]
    put("fleet.engine_sample_max", comma(max(sampled)), SS, "max over repos[].engines.sample.sampled")
    import re as _re

    mins = {int(_re.search(r"fewer than (\d+)", r["reason"]).group(1)) for r in s["repos"] if r.get("status") == "dropped"}
    (mn_,) = mins
    put("fleet.min_merges", str(mn_), SS, "repos[status=dropped].reason: 'fewer than N'")
    for g in ("file", "fn"):
        vals = [int(r[f"n50_{g}"]) for r in table]
        put(f"fleet.n50_{g}.min", str(min(vals)), HS, f"derived: min over repositories of {'file' if g == 'file' else 'function'}.headcount_50")
        put(f"fleet.n50_{g}.max", str(max(vals)), HS, f"derived: max over repositories of {'file' if g == 'file' else 'function'}.headcount_50")
    put("fleet.repos_in_table", str(len(table)), HS, "repositories (length)")
    put("fleet.partial", str(sum(not r["whole"] for r in table)), HS, "derived: repositories with whole_history false")
    for r in table:
        if not r["whole"]:
            slug = r["repo"].split("/")[1]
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
        sha(S)
        cells = [c for c in json.loads(S.read_text()).get("cells", []) if not c.get("simulated")]
    if not cells:
        N["collide.status"] = "in progress"
        TABLES["collide_cells"] = []
        TABLES["collide_verdicts"] = []
        return
    src = rel(S)
    N["collide.status"] = "partial"
    put("collide.cells", str(len(cells)), src, "cells (simulated left out)")
    rows = []
    for c in cells:
        spent = c.get("micro_usd_spent") or 0
        rows.append({
            "arm": c["arm"], "agents": str(c["agents"]), "model": c.get("model", ""),
            "conflicts": str(c["conflicts"]), "rejected": str(c["rejected_landings"]),
            "broken": str(c.get("trunk_broken", 0)),
            "wasted": pct(c["wasted_share"], 0) if c.get("wasted_share") is not None else "n/a",
            "blocked": f(c.get("blocked_ms_total", 0) / 1000, 0) + " s",
            "spent": usd(spent / 1e6),
            "aborted": "yes" if c.get("aborted") else "",
        })
        for k in ("conflicts", "rejected", "broken", "wasted", "blocked", "spent"):
            ROWS.append({"key": f"collide.{c['run_id']}.{k}", "value": rows[-1][k], "src": src,
                         "field": f"cells[run_id={c['run_id']}]." + {
                             "conflicts": "conflicts", "rejected": "rejected_landings", "broken": "trunk_broken",
                             "wasted": "wasted_share", "blocked": "blocked_ms_total / 1000",
                             "spent": "micro_usd_spent / 1e6"}[k]})
    TABLES["collide_cells"] = rows
    verdicts = []
    if V.exists():
        sha(V)
        v = json.loads(V.read_text())
        for x in v.get("predictions", []):
            verdicts.append({"metric": x["metric"], "verdict": x["verdict"]})
            ROWS.append({"key": f"collide.verdict.{x['metric']}", "value": x["verdict"], "src": rel(V),
                         "field": f"predictions[metric={x['metric']}].verdict"})
        sizes = v.get("team_sizes_run", [])
        put("collide.sizes", " and ".join(map(str, sizes)) if sizes else "none", rel(V), "team_sizes_run")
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
    if P.exists():
        sha(P)
        pr = json.loads(P.read_text())
        N["ts.prereg"] = "committed"
        rec = pr.get("recorded_at")
        if rec:
            put("ts.prereg.recorded", rec.replace("T", " ").replace("Z", " UTC"), rel(P), "recorded_at")
    if S.exists():
        sha(S)
        sm = json.loads(S.read_text())
        res = sm.get("result")
        verdict = sm.get("verdict") or (res.get("verdict") if isinstance(res, dict) else None)
        if isinstance(verdict, str):
            put("ts.verdict", verdict, rel(S), "verdict")
            N["ts.status"] = "done"
        else:
            N["ts.status"] = "results present, not yet read into the paper"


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

    # Figure 3: engines on the files git could not merge.
    fig, ax = plt.subplots(figsize=(W, 1.45), constrained_layout=True)
    tab = [r for r in TABLES["engines"] if r["scope"] == "git_conflict"]
    total = tab[0]["clean"] + tab[0]["conflict"] + tab[0]["error"]
    order = ["git", "dibs", "weave", "mergiraf"]
    label = {"git": "git", "dibs": "Dibs", "weave": "weave", "mergiraf": "Mergiraf"}
    for i, eng in enumerate(order):
        r = next(x for x in tab if x["engine"] == eng)
        left = 0
        for k, color, hatch in (("match", ACCENT, None), ("differ", GREY, None), ("conflict", LIGHT, None),
                                 ("error", INK, None)):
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
    from matplotlib.patches import Patch

    ax.legend(handles=[Patch(color=ACCENT, label="clean, matches commit"), Patch(color=GREY, label="clean, differs"),
                       Patch(color=LIGHT, label="conflict")],
              fontsize=5.8, ncol=3, loc="lower center", bbox_to_anchor=(0.45, 1.0), handlelength=1.0,
              columnspacing=0.8)
    fig.savefig(BUILD / "fig_engines.svg")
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
    for k in ("fleet.status", "collide.status", "ts.status"):
        L.append(f"- `{k}`: {N[k]}")
    L.append("")
    (PAPER / "SOURCES.md").write_text("\n".join(L))


def main() -> None:
    BUILD.mkdir(parents=True, exist_ok=True)
    rows = published()
    do_published(rows)
    do_model()
    do_capacity()
    do_replay()
    do_tla()
    do_prereg()
    do_collide()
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
