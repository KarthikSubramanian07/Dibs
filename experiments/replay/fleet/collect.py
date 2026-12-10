#!/usr/bin/env python3
"""Collect the results of replay-fleet runs into results/replay/fleet/.

    python3 experiments/replay/fleet/collect.py --run 123456789
    python3 experiments/replay/fleet/collect.py --run 111 --run 222   # later runs win
    python3 experiments/replay/fleet/collect.py --from DIR            # artifacts already on disk

Writes, under --out (default results/replay/fleet):
    <owner>__<name>.json   per repository: fleet provenance, corpus summary,
                           and the dibs-replay report
    summary.json           per repository and total
    README.md              the same as tables

Standard library only. --run needs the GitHub CLI (`gh`), logged in.
"""

from __future__ import annotations

import argparse
import atexit
import json
import math
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
TEAM_SIZES = (2, 4, 8, 16)
ENGINES = ("git", "mergiraf", "weave", "dibs")
RANK = {"ok": 4, "incomplete": 3, "counted": 2, "dropped": 1, "failed": 0, "started": 0}
# Per-unit touch counts are large (one entry per file or function ever
# changed). They stay in the run artifact; the committed files keep sizes.
BIG_KEYS = ("unit_touches",)


def sh(*args: str) -> str:
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout


def download(run: str, into: Path) -> str:
    """Download the per-repository artifacts of one run; return its URL."""
    info = json.loads(sh("gh", "run", "view", run, "--json", "url,status,conclusion,headSha"))
    dest = into / run
    dest.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["gh", "run", "download", run, "-D", str(dest), "-p", "fleet-*__*"],
        check=False,
    )
    print(f"run {run}: {info['status']} {info.get('conclusion') or ''} {info['url']}", file=sys.stderr)
    return info["url"]


def load_dir(art: Path, run_url: str | None) -> dict | None:
    fleet_path = art / "fleet.json"
    if not fleet_path.exists():
        return None
    fleet = json.loads(fleet_path.read_text())
    if run_url and fleet.get("run_url") in (None, "", "local"):
        fleet["run_url"] = run_url
    entry = {"fleet": fleet, "corpus_summary": None, "report": None, "corpus_counts": None}
    for name, key in (("corpus-summary.json", "corpus_summary"), ("corpus-counts.json", "corpus_counts")):
        p = art / name
        if p.exists():
            entry[key] = json.loads(p.read_text())
    if (art / "report.json").exists():
        entry["report"] = json.loads((art / "report.json").read_text())
    else:
        # combine did not run: keep whichever half exists.
        parts = {}
        for half in ("engines", "collide"):
            p = art / f"{half}.json"
            if p.exists():
                parts[half] = json.loads(p.read_text())
        if parts:
            base = dict(next(iter(parts.values())))
            base["engines"] = parts.get("engines", {}).get("engines")
            base["collide"] = parts.get("collide", {}).get("collide")
            entry["report"] = base
    return entry


def strip_big(obj):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k in BIG_KEYS and isinstance(v, dict):
                out[k + "_count"] = len(v)
            else:
                out[k] = strip_big(v)
        return out
    if isinstance(obj, list):
        return [strip_big(v) for v in obj]
    return obj


def pct(a: int | None, b: int | None) -> float | None:
    if not a and a != 0 or not b:
        return None
    return round(100.0 * a / b, 2)


def curve_points(points: list | None) -> dict:
    out = {}
    for p in points or []:
        if p.get("n") in TEAM_SIZES:
            out[str(p["n"])] = {k: p[k] for k in ("p", "lo", "hi", "trials", "collided") if k in p}
    return out


def git_verdicts(entry: dict) -> dict:
    """git's verdict over every extracted merge."""
    cs = entry.get("corpus_summary")
    if cs and "counts" in cs:
        c = cs["counts"]
        return {
            "records": c["records"],
            "git_clean": c["git_clean"],
            "git_conflicted": c["git_conflicted"],
            "git_failed": c["merge_tree_failed"],
            "clean_hand_edited": c["clean_hand_edited"],
            "with_both_changed": c["with_both_changed"],
            "mainline": c["mainline"],
            "source": "corpus summary.json",
        }
    cc = entry.get("corpus_counts")
    if cc:
        return dict(cc, source="counted from the extracted prefix")
    return {}


def repo_row(entry: dict) -> dict:
    f = entry["fleet"]
    rep = entry.get("report") or {}
    row = {
        "repo": f["repo"],
        "status": f.get("status"),
        "reason": f.get("reason") or None,
        "run_url": f.get("run_url"),
        "head": f.get("head"),
        "head_date": f.get("head_date"),
        "merges_two_parent_in_history": f.get("merges_two_parent"),
        "merges_total_in_history": f.get("merges_total"),
        "merges_extracted": f.get("merges_extracted"),
        "extraction": f.get("extract"),
        "engines_stage": f.get("engines"),
        "collide_stage": f.get("collide"),
        "git": git_verdicts(entry),
    }
    eng = rep.get("engines")
    if eng:
        m = eng.get("merges", {})
        conflicted_files = eng.get("common", {}).get("git_conflict", {})
        per = conflicted_files.get("per_engine", {})
        row["engines"] = {
            "engines_run": eng.get("engines"),
            "missing": rep.get("provenance", {}).get("tools", {}).get("missing"),
            "versions": rep.get("provenance", {}).get("tools", {}).get("engines"),
            "sample": rep.get("selection"),
            "progress": rep.get("progress"),
            "coverage": engine_coverage(rep, (entry.get("corpus_counts") or {}).get("with_both_changed")) + extraction_note(f),
            "every_merge": engine_coverage(rep) == "every merge",
            "merges_replayed": m.get("merges"),
            "merges_complete": m.get("complete"),
            "merges_git_conflicted": m.get("complete_git_conflicted"),
            "merges_considered_git_conflicted": m.get("considered_git_conflicted", {}),
            "merges_resolved": m.get("resolved_git_conflicted", {}),
            "merges_resolved_ws_equal": m.get("resolved_git_conflicted_ws_equal", {}),
            "git_conflicted_files": conflicted_files.get("files"),
            "on_git_conflicted_files": {
                e: {
                    "clean": per[e].get("clean"),
                    "clean_matches_maintainer_ws": per[e].get("clean_ws_equal"),
                    "clean_differs_from_maintainer": per[e].get("clean_differs"),
                    "conflict": per[e].get("conflict"),
                    "error": per[e].get("error"),
                    "timeout": per[e].get("timeout"),
                }
                for e in ENGINES
                if e in per
            },
            "on_all_files": {
                e: {
                    "calls": s.get("calls"),
                    "clean": s.get("clean"),
                    "clean_differs_from_maintainer": s.get("clean_differs"),
                    "git_clean_this_conflict": s.get("vs_git", {}).get("git_clean_this_conflict"),
                    "median_ms": s.get("time", {}).get("median_ms"),
                }
                for e, s in eng.get("per_engine", {}).items()
            },
        }
    col = rep.get("collide")
    if col:
        g = col.get("granularities", {})
        row["collisions"] = {
            "topics": col.get("topics"),
            "span": col.get("span"),
            "file": curve_points(g.get("file", {}).get("collisions")),
            "function": curve_points(g.get("function", {}).get("collisions")),
            "git_conflict_windows": curve_points(col.get("git_conflict_windows")),
            "progress": rep.get("progress") if not eng else None,
        }
    return row


def fmt_p(pt: dict | None) -> str:
    if not pt:
        return ""
    return f"{100 * pt['p']:.1f}% [{100 * pt['lo']:.1f}, {100 * pt['hi']:.1f}]"


def fmt_n(x) -> str:
    return "" if x is None else f"{x:,}"


def write_readme(path: Path, summary: dict, heads: list[dict]) -> None:
    t = summary["total"]
    rows = summary["repos"]
    L = []
    L.append("# Replay fleet results\n")
    L.append(
        "Merges of public repositories replayed on GitHub Actions runners by "
        "`.github/workflows/replay-fleet.yml`. Every row names the workflow run it "
        "came from; `experiments/replay/fleet/README.md` says how to reproduce it. "
        "Generated by `experiments/replay/fleet/collect.py`; do not edit by hand.\n"
    )
    L.append("## Totals\n")
    L.append(f"- Candidate repositories counted: {t['repos_listed']}; replayed: {t['repos_replayed']}; dropped for fewer than {t['min_merges']} two-parent merges: {t['repos_dropped']}; failed: {t['repos_failed']}; counted but not yet replayed: {t['repos_counted_only']}.")
    L.append(f"- Two-parent merges in the histories of the replayed repositories: {fmt_n(t['merges_in_history'])}.")
    L.append(f"- Merges extracted and given git's verdict: {fmt_n(t['merges_extracted'])} ({fmt_n(t['git_conflicted'])} conflicted under git, {t['git_conflicted_pct']}%).")
    L.append(
        f"- Merges replayed through the engines: {fmt_n(t['engine_merges_replayed'])}, holding {fmt_n(t['git_conflicted_files'])} files that git reported as conflicted. "
        f"Every merge with a both-changed file in {t['engine_repos_every_merge']} repositories"
        + (f"; part of the history in {len(t['engine_repos_partial'])}: " + "; ".join(f"{k}, {v}" for k, v in t["engine_repos_partial"].items()) if t["engine_repos_partial"] else "")
        + ". The Engine coverage column below gives each repository."
    )
    for e in ENGINES:
        r = t["engines_on_git_conflicted_files"].get(e)
        if r:
            L.append(
                f"- {e}: on git-conflicted files, clean on {fmt_n(r['clean'])}, of which "
                f"{fmt_n(r['clean_matches_maintainer_ws'])} match what the maintainer committed "
                f"(whitespace ignored) and {fmt_n(r['clean_differs_from_maintainer'])} differ from it."
            )
    L.append("")
    if heads:
        L.append("## Headcount\n")
        L.append(
            "How many agents a codebase holds before a collision is more likely than not (50%), "
            "or before it reaches 10%: the closed form of `model/dibs_model/capacity.py` applied "
            "to the measured chance that two changes merged next to each other on the mainline "
            "touch the same file or the same function. Ranges come from the 95% interval of that "
            "chance. These are lower bounds (see the caveat in `headcount.json`). Rows marked "
            "sample stand on part of the history only.\n"
        )
        L.append("| Repository | Mainline merges used | Pair overlap, file | Headcount 50% / 10%, file | Pair overlap, function | Headcount 50% / 10%, function | History |")
        L.append("| --- | ---: | ---: | ---: | ---: | ---: | --- |")
        def cell(c, k):
            if not c:
                return ""
            v, r = c[k], c[k + "_range"]
            return f"{v} ({r[0]} to {r[1]})" if r[0] != r[1] else f"{v}"
        for h in sorted(heads, key=lambda h: -((h.get("function") or {}).get("headcount_50") or 0)):
            fi, fu = h.get("file"), h.get("function")
            L.append(
                f"| {h['repo']} | {fmt_n(h.get('mainline_topics_in_curves'))} | "
                f"{100 * fi['pair_overlap']:.1f}% | {cell(fi, 'headcount_50')} / {cell(fi, 'headcount_10')} | "
                f"{100 * fu['pair_overlap']:.1f}% | {cell(fu, 'headcount_50')} / {cell(fu, 'headcount_10')} | "
                f"{'whole' if h['whole_history'] else 'sample'} |"
                if fi and fu else f"| {h['repo']} | | | | | | |"
            )
        L.append("")
    L.append("## Per repository\n")
    L.append("| Repository | Status | Two-parent merges in history | Extracted | Conflicted under git | Merges through the engines | Engine coverage | Run |")
    L.append("| --- | --- | ---: | ---: | ---: | ---: | --- | --- |")
    for r in rows:
        g = r.get("git", {})
        e = r.get("engines") or {}
        run = f"[run]({r['run_url']})" if r.get("run_url", "").startswith("http") else ""
        ext = fmt_n(r.get("merges_extracted"))
        if r.get("extraction") and r["extraction"] != "complete" and r.get("merges_extracted"):
            ext += " (oldest, partial)"
        conf = ""
        if g.get("records"):
            conf = f"{fmt_n(g['git_conflicted'])} ({pct(g['git_conflicted'], g['records'])}%)"
        status = r["status"] or ""
        if r.get("reason"):
            status += f": {r['reason']}"
        L.append(
            f"| {r['repo']} | {status} | {fmt_n(r.get('merges_two_parent_in_history'))} | {ext} | {conf} | "
            f"{fmt_n(e.get('merges_replayed'))} | {e.get('coverage') or ''} | {run} |"
        )
    L.append("")
    L.append("## Engines on the files git reported as conflicted\n")
    L.append("Clean means the engine produced a file with no conflict. Matches means equal to the file the maintainer committed once whitespace is removed. Differs means clean but not equal: a silent wrong merge or a different valid one, which the numbers alone cannot tell apart.\n")
    L.append("| Repository | Files | " + " | ".join(f"{e} clean / matches / differs" for e in ENGINES) + " |")
    L.append("| --- | ---: | " + " | ".join("---" for _ in ENGINES) + " |")
    for r in rows:
        e = r.get("engines")
        if not e:
            continue
        cells = []
        for name in ENGINES:
            x = e["on_git_conflicted_files"].get(name)
            cells.append(
                f"{x['clean']} / {x['clean_matches_maintainer_ws']} / {x['clean_differs_from_maintainer']}" if x else "absent"
            )
        L.append(f"| {r['repo']} | {fmt_n(e.get('git_conflicted_files'))} | " + " | ".join(cells) + " |")
    L.append("")
    L.append("Whole merges: of the replayed merges that git reported as conflicted, how many each engine merged with every conflicted file clean. Each engine is counted only over the merges where it ran on every file (mergiraf and weave skip most files git merged cleanly), so the denominators differ.\n")
    L.append("| Repository | " + " | ".join(f"{e} resolved / considered" for e in ENGINES) + " |")
    L.append("| --- | " + " | ".join("---" for _ in ENGINES) + " |")
    for r in rows:
        e = r.get("engines")
        if not e:
            continue
        cons, res = e.get("merges_considered_git_conflicted") or {}, e.get("merges_resolved") or {}
        L.append(f"| {r['repo']} | " + " | ".join(
            f"{res.get(n, 0)} / {cons[n]}" if n in cons else "absent" for n in ENGINES) + " |")
    L.append("")
    L.append("## Collision probability by team size\n")
    L.append("Probability that among n topics merged next to each other on the mainline, two touched the same file (or the same function), with 95% bootstrap intervals.\n")
    L.append("| Repository | Topics | " + " | ".join(f"file n={n}" for n in (2, 8)) + " | " + " | ".join(f"function n={n}" for n in (2, 8)) + " |")
    L.append("| --- | ---: | --- | --- | --- | --- |")
    for r in rows:
        c = r.get("collisions")
        if not c:
            continue
        L.append(
            f"| {r['repo']} | {fmt_n(c.get('topics'))} | "
            + " | ".join(fmt_p(c["file"].get(str(n))) for n in (2, 8))
            + " | "
            + " | ".join(fmt_p(c["function"].get(str(n))) for n in (2, 8))
            + " |"
        )
    L.append("")
    if t["collision_spread"]:
        L.append("Spread across repositories (not pooled: each repository is its own population):\n")
        L.append("| Grain | n | min | median | max | repositories |")
        L.append("| --- | ---: | ---: | ---: | ---: | ---: |")
        for key, s in t["collision_spread"].items():
            grain, n = key.split(":")
            L.append(f"| {grain} | {n} | {100*s['min']:.1f}% | {100*s['median']:.1f}% | {100*s['max']:.1f}% | {s['repos']} |")
        L.append("")
    L.append("## Limits\n")
    for line in summary["limits"]:
        L.append(f"- {line}")
    L.append("")
    path.write_text("\n".join(L))


# --------------------------------------------------------------------------
# Headcount: the agent capacity of model/dibs_model/capacity.py, recomputed
# here with the standard library so the collector needs no numpy. The test
# in experiments/replay/fleet/test_collect.py checks the two agree.
# --------------------------------------------------------------------------

THRESHOLDS = (0.5, 0.1)
LOWER_BOUND_CAVEAT = (
    "Lower bound. The closed form treats the N (N - 1) / 2 pairs as colliding "
    "independently; when agents pick units independently that overstates the chance "
    "of some collision (Harris inequality), so the true headcount is at least this. "
    "q comes from two changes merged next to each other on the mainline, the closest "
    "the history gets to two agents working at once. A shared unit is contention, not "
    "a merge failure. Function level counts files the parser cannot split as one unit."
)


def any_collision(q: float, n: int) -> float:
    if n < 2 or q <= 0.0:
        return 0.0
    if q >= 1.0:
        return 1.0
    return -math.expm1(n * (n - 1) // 2 * math.log1p(-q))


def capacity(q: float, theta: float) -> int | None:
    """Largest N with 1 - (1 - q)^(N (N - 1) / 2) <= theta; None when q is 0."""
    if q <= 0.0:
        return None
    if q >= 1.0:
        return 1
    m = math.log1p(-theta) / math.log1p(-q)
    n = math.floor((1.0 + math.sqrt(1.0 + 8.0 * m)) / 2.0)
    while n >= 2 and any_collision(q, n) > theta:
        n -= 1
    while any_collision(q, n + 1) <= theta:
        n += 1
    return max(n, 1)


def coverage(entry: dict) -> dict:
    """How much of the history the collision curves stand on."""
    f = entry["fleet"]
    col = (entry.get("report") or {}).get("collide") or {}
    counts = entry.get("corpus_counts") or {}
    mainline_corpus = counts.get("mainline")
    if mainline_corpus is None and entry.get("corpus_summary"):
        mainline_corpus = entry["corpus_summary"]["counts"].get("mainline")
    used = col.get("topics_mainline")
    extract_complete = f.get("extract") == "complete"
    curves_complete = used is not None and mainline_corpus is not None and used >= mainline_corpus
    whole = extract_complete and curves_complete and not f.get("settings", {}).get("max_merges")
    return {
        "merges_in_history": f.get("merges_two_parent"),
        "merges_extracted": f.get("merges_extracted"),
        "mainline_merges_extracted": mainline_corpus,
        "mainline_topics_in_curves": used,
        "topics_used": col.get("topics"),
        "span": col.get("span"),
        "whole_history": bool(whole),
        "sample_note": None if whole else (
            f"Sample: the oldest {fmt_n(used)} mainline merges of {fmt_n(f.get('merges_two_parent'))} "
            f"two-parent merges in the history (extraction {f.get('extract')}, "
            f"cap {f.get('settings', {}).get('max_merges') or 'none'}). Not the full history."
        ),
    }


def model_entry(entry: dict) -> dict | None:
    """One repository in the shape capacity.py reads (a dibs-replay/v1 collision file)."""
    rep = entry.get("report") or {}
    if not rep.get("collide"):
        return None
    f = entry["fleet"]
    prov = rep.get("provenance", {})
    return {
        "schema": "dibs-replay/v1",
        "repo": f["repo"],
        "synthetic": False,
        "provenance": {
            "command": prov.get("command"),
            "date": prov.get("date"),
            "dibs_commit": prov.get("dibs_commit"),
            "repo_head": f.get("head"),
            "run_url": f.get("run_url"),
        },
        "coverage": coverage(entry),
        "collide": strip_big(rep["collide"]),
    }


def headcount_row(entry: dict) -> dict | None:
    rep = entry.get("report") or {}
    col = rep.get("collide")
    if not col:
        return None
    f = entry["fleet"]
    row = {"repo": f["repo"], "run_url": f.get("run_url"), "head": f.get("head")}
    row.update(coverage(entry))
    for grain in ("file", "function"):
        g = col.get("granularities", {}).get(grain)
        pt = (g or {}).get("pair_adjacent")
        if not pt:
            row[grain] = None
            continue
        cell = {
            "pair_overlap": round(pt["p"], 6),
            "pair_overlap_interval": [round(pt["lo"], 6), round(pt["hi"], 6)],
            "pairs": pt.get("trials"),
        }
        for t in THRESHOLDS:
            key = f"headcount_{int(t * 100)}"
            cell[key] = capacity(pt["p"], t)
            cell[key + "_range"] = [capacity(pt["hi"], t), capacity(pt["lo"], t)]
        rnd = g.get("pair_random")
        if rnd:
            cell["pair_overlap_random_pairs"] = round(rnd["p"], 6)
            cell["headcount_50_random_pairs"] = capacity(rnd["p"], 0.5)
        touches = g.get("unit_touches") or {}
        topics = col.get("topics") or 0
        if touches and topics:
            cell["hottest"] = [
                {"unit": u, "share_of_changes": round(t / topics, 4)}
                for u, t in sorted(touches.items(), key=lambda x: (-x[1], x[0]))[:3]
            ]
        cell["units"] = g.get("units")
        cell["effective_units"] = g.get("effective_units")
        cell["mean_footprint"] = g.get("mean_footprint")
        row[grain] = cell
    row["caveat"] = LOWER_BOUND_CAVEAT
    return row


def engines_score(e: dict) -> tuple:
    rep = e.get("report") or {}
    if not rep.get("engines"):
        return (-1,)
    sel, prog = rep.get("selection") or {}, rep.get("progress") or {}
    complete = bool(prog.get("complete"))
    # Every merge beats a seeded sample, and a finished seeded sample beats a run over every merge
    # that stopped on its time budget (that one covers the oldest merges only).
    return (sel.get("mode") == "all" and complete, complete, prog.get("merges_replayed") or 0)


def collide_score(e: dict) -> tuple:
    col = (e.get("report") or {}).get("collide")
    if not col:
        return (-1,)
    cov = coverage(e)
    return (cov["whole_history"], col.get("topics_mainline") or 0)


def merge_candidates(cands: list[dict]) -> dict:
    """One entry per repository: the collision curves and the engine replay each
    from the run that covered the most, joined only when both name the same commit.
    Among equals the later run wins (runs are read in the order given)."""
    best = cands[0]
    for c in cands[1:]:
        if RANK.get(c["fleet"].get("status"), 0) >= RANK.get(best["fleet"].get("status"), 0):
            best = c
    col = max(cands, key=lambda c: (collide_score(c), cands.index(c)))
    eng = max(cands, key=lambda c: (engines_score(c), cands.index(c)))
    base = col if collide_score(col)[0] != -1 else (eng if engines_score(eng)[0] != -1 else best)
    merged = dict(base)
    merged["fleet"] = dict(base["fleet"])
    rep = dict(base.get("report") or {})
    if engines_score(eng)[0] != -1 and eng["fleet"].get("head") == base["fleet"].get("head"):
        erep = eng["report"]
        for k in ("engines", "selection", "progress", "plan"):
            rep[k] = erep.get(k)
        if eng is not base:
            rep["provenance_engines"] = erep.get("provenance")
            merged["fleet"]["engines_run_url"] = eng["fleet"].get("run_url")
            merged["fleet"]["engines"] = eng["fleet"].get("engines")
    if rep:
        merged["report"] = rep
    merged["fleet"]["collide_run_url"] = base["fleet"].get("run_url") if rep.get("collide") else None
    return merged


# --------------------------------------------------------------------------
# Conflicts: the counterfactual of a claim on a function
# --------------------------------------------------------------------------

BOOT_REPS = 10000
BOOT_SEED = 20261210
CONFLICT_RULES = [
    "A merge counts when it has two parents and both sides changed at least one file to different contents (a both-changed file).",
    "A both-changed file is replayed with the merge base, both sides and the committed result, read from the corpus. Files are left out when the merge has several merge bases (git merges against a virtual base the corpus does not store), when one side deleted the file, and when it is a symbolic link or a submodule. Added on both sides (no base) are counted separately.",
    "A real conflict is a replayed file where `git merge-file -p --diff-algorithm=histogram ours base theirs` reports a conflict.",
    "The engine row runs every engine on every replayed file the corpus verdict marks conflicted, with no cap: the corpus verdict is `git merge-tree --write-tree` on the two parents, the same merge the repository recorded. It is a different git command from the real-conflict count above (`git merge-file` on the three file versions), and the two disagree on a few hundred files: `engine_row_vs_real_conflicts` in `pooled` gives the exact overlap, and git's own row inside the engine row shows the files `git merge-file` merges cleanly.",
    "The same-entity classification needs a parser: only files in a language dibs parses (C, Go, JavaScript, TypeScript, Python, Rust) count, and both sides' changes are mapped to the functions, methods, structs, classes or other named entities they touched. Same entity means the two sides' sets share one.",
    "A file in a parsed language where a side changed code outside any named entity counts that change against a whole-file unit, so it overlaps whatever the other side changed in that file.",
    "Pooled shares are ratios of sums over repositories. The interval resamples repositories with replacement (10,000 replicates, seed 20261210) and takes the 2.5th and 97.5th percentiles, so it reflects how much the share varies between codebases, not only within one.",
]


def extraction_note(f: dict) -> str:
    """Empty when the corpus holds the whole history; otherwise which part of it."""
    if f.get("extract") in (None, "complete"):
        return ""
    return f" of the extracted history (the oldest {fmt_n(f.get('merges_extracted'))} of {fmt_n(f.get('merges_two_parent'))} two-parent merges; extraction stopped on its time budget)"


def engine_coverage(rep: dict, with_both: int | None = None) -> str:
    """What the engines actually ran on, in words, from the report's own selection and progress."""
    sel, prog = rep.get("selection") or {}, rep.get("progress") or {}
    done, of = prog.get("merges_replayed"), sel.get("records_with_both") or with_both
    if sel.get("mode") == "all" and prog.get("complete"):
        return "every merge"
    if sel.get("mode") == "sample":
        return f"seeded uniform sample of {fmt_n(sel.get('sampled') or done)} of {fmt_n(of)} merges" + (
            "" if prog.get("complete") else f", {fmt_n(done)} replayed before the time budget")
    return f"oldest {fmt_n(done)} of {fmt_n(of)} merges (stopped on its time budget)"


def conflict_row(entry: dict) -> dict | None:
    rep = entry.get("report") or {}
    eng = rep.get("engines")
    if not eng:
        return None
    f = entry["fleet"]
    eo = eng.get("entity_overlap") or {}
    git = (eng.get("per_engine") or {}).get("git") or {}
    sel, prog = rep.get("selection") or {}, rep.get("progress") or {}
    counts = entry.get("corpus_counts") or {}
    all_merges = sel.get("mode") == "all" and bool(prog.get("complete"))
    strata = eng.get("common") or {}
    return {
        "repo": f["repo"],
        "head": f.get("head"),
        "run_url": f.get("engines_run_url") or f.get("run_url"),
        "coverage": "every merge with a both-changed file" + extraction_note(f) if all_merges else (
            f"sample of {fmt_n(prog.get('merges_replayed'))} of {fmt_n(sel.get('records_with_both') or counts.get('with_both_changed'))} merges with a both-changed file"
            + (" (seeded, uniform)" if sel.get("mode") == "sample" else " (stopped on its time budget, oldest first)")
        ),
        "all_merges": all_merges,
        "merges_in_corpus": counts.get("records") or (entry.get("corpus_summary") or {}).get("counts", {}).get("records"),
        "merges_with_both_changed": counts.get("with_both_changed"),
        "merges_replayed": prog.get("merges_replayed"),
        "both_changed_files": eng.get("files_total"),
        "files_replayed": eng.get("files_replayed"),
        "files_skipped": eng.get("files_skipped"),
        "files_added_on_both_sides": eng.get("files_add_add"),
        "real_conflicts": git.get("conflict"),
        "real_conflicts_parsed": eo.get("git_conflict"),
        "parsed_files": eo.get("grammar_files"),
        "real_conflicts_same_entity": eo.get("git_conflict_with_overlap"),
        "real_conflicts_different_entities": eo.get("git_conflict_without_overlap"),
        "real_conflicts_different_entities_dibs_clean": eo.get("git_conflict_without_overlap_dibs_clean"),
        "same_entity_overlaps": eo.get("overlap"),
        "same_entity_overlaps_git_clean": eo.get("git_clean_with_overlap"),
        "engines_on_real_conflicts": (strata.get("git_conflict") or {}),
        "engines_on_git_clean_sample": (strata.get("git_clean_sample") or {}),
        "git_agrees_with_corpus": eng.get("git_agrees_with_corpus"),
        "git_disagrees_with_corpus": eng.get("git_disagrees_with_corpus"),
    }


def ratio(rows: list[dict], num: str, den: str) -> float | None:
    d = sum(r.get(den) or 0 for r in rows)
    return None if not d else sum(r.get(num) or 0 for r in rows) / d


def boot_interval(rows: list[dict], num: str, den: str) -> list[float] | None:
    import random

    rows = [r for r in rows if r.get(den)]
    if len(rows) < 2:
        return None
    rng = random.Random(BOOT_SEED)
    vals = []
    for _ in range(BOOT_REPS):
        pick = [rows[rng.randrange(len(rows))] for _ in rows]
        v = ratio(pick, num, den)
        if v is not None:
            vals.append(v)
    vals.sort()
    return [round(vals[int(0.025 * len(vals))], 4), round(vals[min(len(vals) - 1, int(0.975 * len(vals)))], 4)]


SUM_KEYS = ("merges_in_corpus", "merges_with_both_changed", "merges_replayed", "both_changed_files",
            "files_replayed", "real_conflicts", "parsed_files", "real_conflicts_parsed",
            "real_conflicts_same_entity", "real_conflicts_different_entities",
            "real_conflicts_different_entities_dibs_clean", "same_entity_overlaps",
            "same_entity_overlaps_git_clean", "files_added_on_both_sides",
            "git_agrees_with_corpus", "git_disagrees_with_corpus")


def pool(rows: list[dict]) -> dict:
    out = {k: sum(r.get(k) or 0 for r in rows) for k in SUM_KEYS}
    out["repos"] = len(rows)
    skipped: dict[str, int] = {}
    for r in rows:
        for k, v in (r.get("files_skipped") or {}).items():
            skipped[k] = skipped.get(k, 0) + v
    out["files_skipped"] = skipped
    for name, num, den in (
        ("share_of_parsed_conflicts_same_entity", "real_conflicts_same_entity", "real_conflicts_parsed"),
        ("share_of_same_entity_overlaps_git_merged_clean", "same_entity_overlaps_git_clean", "same_entity_overlaps"),
    ):
        v = ratio(rows, num, den)
        out[name] = None if v is None else round(v, 4)
        out[name + "_interval"] = boot_interval(rows, num, den)
    engines: dict[str, dict] = {}
    for stratum in ("engines_on_real_conflicts", "engines_on_git_clean_sample"):
        acc: dict = {"files": 0, "per_engine": {}}
        for r in rows:
            st = r.get(stratum) or {}
            acc["files"] += st.get("files") or 0
            for e, c in (st.get("per_engine") or {}).items():
                tgt = acc["per_engine"].setdefault(e, {})
                for k, v in c.items():
                    tgt[k] = tgt.get(k, 0) + (v or 0)
        engines[stratum] = acc
    out.update(engines)
    er = engines["engines_on_real_conflicts"]
    git_row = er["per_engine"].get("git") or {}
    both = git_row.get("conflict", 0)
    out["engines_on_real_conflicts"]["description"] = (
        "Every replayed file the corpus verdict (git merge-tree on the two parents) marks conflicted, each engine run on every one of them; no cap and no sample within the repositories pooled."
    )
    out["engine_row_vs_real_conflicts"] = {
        "engine_row_files": er["files"],
        "real_conflicts": out["real_conflicts"],
        "in_both": both,
        "engine_row_only": er["files"] - both,
        "real_conflicts_only": out["real_conflicts"] - both,
        "note": "The engine row counts files git merge-tree left conflicted; real_conflicts counts files git merge-file fails on. engine_row_only are files merge-tree conflicted and merge-file merged; real_conflicts_only are files merge-file conflicted and merge-tree merged (those ran through the engines only if they fell in the 5% clean sample).",
    }
    return out


def pct_str(v: float | None, iv: list[float] | None = None) -> str:
    if v is None:
        return "n/a"
    s = f"{100 * v:.1f}%"
    if iv:
        s += f" (95% interval over repositories {100 * iv[0]:.1f}% to {100 * iv[1]:.1f}%)"
    return s


def conflicts_doc(entries: dict, run_urls: list[str]) -> dict:
    rows = [r for r in (conflict_row(entries[k]) for k in sorted(entries, key=str.lower)) if r]
    full = [r for r in rows if r["all_merges"]]
    pooled_all = pool(full) if full else None
    pooled_any = pool(rows)
    p = pooled_all if pooled_all and pooled_all["repos"] else pooled_any
    basis = "every merge" if p is pooled_all else "every merge where available, a sample elsewhere"
    one = (
        f"Across {p['repos']} open-source repositories and {fmt_n(p['merges_replayed'])} real merges where both sides changed the same file, "
        f"git could not merge {fmt_n(p['real_conflicts'])} files. Of the {fmt_n(p['real_conflicts_parsed'])} of those in a language dibs parses, "
        f"{fmt_n(p['real_conflicts_same_entity'])} ({pct_str(p['share_of_parsed_conflicts_same_entity'])}) had both sides change the same function or other named entity: "
        f"a claim on that entity would have shown the overlap before either side wrote code. "
        f"The cost: of {fmt_n(p['same_entity_overlaps'])} same-entity overlaps, git merged {fmt_n(p['same_entity_overlaps_git_clean'])} "
        f"({pct_str(p['share_of_same_entity_overlaps_git_merged_clean'])}) cleanly anyway, work a claim would have held up for nothing."
    )
    er, rc = p["engines_on_real_conflicts"], p["engine_row_vs_real_conflicts"]
    ecells = []
    for e in ENGINES:
        c = er["per_engine"].get(e)
        if c and er["files"]:
            ecells.append(f"{e} {fmt_n(c.get('clean'))} ({100 * c.get('clean', 0) / er['files']:.1f}%)")
    engine_line = (
        f"On all {fmt_n(er['files'])} replayed files the recorded merge left conflicted (git merge-tree; {fmt_n(rc['in_both'])} of them are among the "
        f"{fmt_n(p['real_conflicts'])} real conflicts above), each engine ran on every file, and merged cleanly: " + ", ".join(ecells) + "."
    )
    return {
        "schema": "dibs-replay-fleet-conflicts/v1",
        "one_line": one,
        "engine_line": engine_line,
        "one_line_basis": basis,
        "rules": CONFLICT_RULES,
        "pooled": pooled_all,
        "pooled_including_samples": pooled_any,
        "repos_every_merge": len(full),
        "repos_sampled": [r["repo"] for r in rows if not r["all_merges"]],
        "repos_partial_history": {r["repo"]: r["coverage"] for r in rows if "extracted history" in (r.get("coverage") or "")},
        "per_repo": rows,
        "runs": run_urls,
        "reproduce": [
            "gh workflow run replay-fleet.yml -f repos=file:experiments/replay/fleet/wave4.txt -f stages=engines -f engine_sample=0 -f tools_ref=ebd91532e35ba978038c558948580d1092ca32a2 -f extract_minutes=55 -f engine_minutes=150 -f job_minutes=240",
            "python3 experiments/replay/fleet/collect.py " + " ".join(f"--run {u.rsplit('/', 1)[-1]}" for u in run_urls),
        ],
    }


def conflicts_readme(doc: dict) -> list[str]:
    p = doc["pooled"] or doc["pooled_including_samples"]
    L = ["## What a claim on a function would have caught\n", doc["one_line"] + "\n"]
    L.append(
        f"Pooled over {p['repos']} repositories ({doc['one_line_basis']}; {doc['repos_every_merge']} repositories replayed over every merge"
        + (f", {len(doc['repos_sampled'])} on a sample so far: {', '.join(doc['repos_sampled'])}" if doc["repos_sampled"] else "")
        + ").\n"
    )
    for repo, cov in doc["repos_partial_history"].items():
        L.append(f"{repo}: {cov}.\n")
    L.append("| | Count |")
    L.append("| --- | ---: |")
    for label, k in (
        ("Merges replayed (two parents, at least one both-changed file)", "merges_replayed"),
        ("Both-changed files", "both_changed_files"),
        ("Files replayed", "files_replayed"),
        ("Real conflicts (git merge-file fails)", "real_conflicts"),
        ("Real conflicts in a parsed language", "real_conflicts_parsed"),
        ("of which both sides changed the same function or entity", "real_conflicts_same_entity"),
        ("of which the sides changed different entities", "real_conflicts_different_entities"),
        ("Same-entity overlaps in parsed files (conflicted or not)", "same_entity_overlaps"),
        ("of which git merged cleanly anyway", "same_entity_overlaps_git_clean"),
    ):
        L.append(f"| {label} | {fmt_n(p[k])} |")
    for k, v in sorted(p["files_skipped"].items()):
        L.append(f"| Left out: {k} | {fmt_n(v)} |")
    L.append("")
    L.append(f"- Share of real conflicts a function claim would have surfaced first: **{pct_str(p['share_of_parsed_conflicts_same_entity'], p['share_of_parsed_conflicts_same_entity_interval'])}**.")
    L.append(f"- Share of same-function overlaps git merged cleanly anyway (the cost of claiming): **{pct_str(p['share_of_same_entity_overlaps_git_merged_clean'], p['share_of_same_entity_overlaps_git_merged_clean_interval'])}**.")
    L.append("")
    rc = p["engine_row_vs_real_conflicts"]
    L.append(doc["engine_line"] + "\n")
    L.append(
        f"Four engines, pooled, on every replayed file the recorded merge (`git merge-tree` on the two parents) left conflicted: {fmt_n(rc['engine_row_files'])} files, no cap. "
        f"This is a different git command from the real-conflict count above (`git merge-file` on the file's three versions): {fmt_n(rc['in_both'])} files conflict under both, "
        f"{fmt_n(rc['engine_row_only'])} conflict under merge-tree only (git's clean count in the table), and {fmt_n(rc['real_conflicts_only'])} under merge-file only.\n"
    )
    L.append("| Engine | Clean | Clean and matches the commit | Clean but different | Conflict | Error or timeout |")
    L.append("| --- | ---: | ---: | ---: | ---: | ---: |")
    st = p["engines_on_real_conflicts"]
    for e in ENGINES:
        c = st["per_engine"].get(e)
        if not c:
            continue
        n = st["files"] or 1
        L.append(f"| {e} | {fmt_n(c.get('clean'))} ({100*c.get('clean',0)/n:.1f}%) | {fmt_n(c.get('clean_ws_equal'))} ({100*c.get('clean_ws_equal',0)/n:.1f}%) | {fmt_n(c.get('clean_differs'))} | {fmt_n(c.get('conflict'))} | {fmt_n((c.get('error') or 0) + (c.get('timeout') or 0))} |")
    L.append(f"\nFiles: {fmt_n(st['files'])}, the denominator of every percentage in this table. Matches means equal to the committed file once whitespace is removed.\n")
    st = p["engines_on_git_clean_sample"]
    if st["files"]:
        L.append("The same engines on files git merged cleanly (seeded 5% sample, every engine on every file of it):\n")
        L.append("| Engine | Clean | Matches the commit | Clean but different | Conflict |")
        L.append("| --- | ---: | ---: | ---: | ---: |")
        for e in ENGINES:
            c = st["per_engine"].get(e)
            if c:
                L.append(f"| {e} | {fmt_n(c.get('clean'))} | {fmt_n(c.get('clean_ws_equal'))} | {fmt_n(c.get('clean_differs'))} | {fmt_n(c.get('conflict'))} |")
        L.append(f"\nFiles: {fmt_n(st['files'])}.\n")
    L.append("Per repository:\n")
    L.append("| Repository | Coverage | Real conflicts | Parsed | Same entity | Share | Same-entity overlaps | Git clean anyway | Share |")
    L.append("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    for r in doc["per_repo"]:
        a = (r["real_conflicts_same_entity"] or 0) / r["real_conflicts_parsed"] if r.get("real_conflicts_parsed") else None
        b = (r["same_entity_overlaps_git_clean"] or 0) / r["same_entity_overlaps"] if r.get("same_entity_overlaps") else None
        L.append(f"| {r['repo']} | {'every merge' if r['all_merges'] else 'sample'} | {fmt_n(r['real_conflicts'])} | {fmt_n(r['real_conflicts_parsed'])} | {fmt_n(r['real_conflicts_same_entity'])} | {pct_str(a)} | {fmt_n(r['same_entity_overlaps'])} | {fmt_n(r['same_entity_overlaps_git_clean'])} | {pct_str(b)} |")
    L.append("\nRules for the denominators:\n")
    L += [f"- {x}" for x in doc["rules"]]
    L.append("")
    return L


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", action="append", default=[], help="workflow run id; repeat to merge runs (later ones win)")
    ap.add_argument("--from", dest="src", action="append", default=[], help="directory of downloaded artifacts")
    ap.add_argument("--out", default=str(ROOT / "results/replay/fleet"))
    ap.add_argument("--run-url", default=None, help="run URL for --from directories")
    args = ap.parse_args()
    if not args.run and not args.src:
        ap.error("give --run or --from")

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    sources: list[tuple[Path, str | None]] = [(Path(s), args.run_url) for s in args.src]
    tmp = Path(tempfile.mkdtemp(prefix="fleet-"))
    # Each pass downloads every artifact again (gigabytes); never leave them behind.
    atexit.register(shutil.rmtree, tmp, True)
    run_urls = []
    for run in args.run:
        url = download(run, tmp)
        run_urls.append(url)
        sources.append((tmp / run, url))

    candidates: dict[str, list[dict]] = {}
    for root, url in sources:
        if not root.exists():
            continue
        for art in sorted(p for p in root.iterdir() if p.is_dir()):
            entry = load_dir(art, url)
            if entry:
                candidates.setdefault(entry["fleet"]["repo"], []).append(entry)
    entries = {repo: merge_candidates(c) for repo, c in candidates.items()}
    shown = {r: e for r, e in entries.items() if e["fleet"].get("status") in ("ok", "incomplete")}
    hidden = {r: e for r, e in entries.items() if r not in shown}
    # Dropped and failed repositories are counted, not named.
    for stale in out.glob("*__*.json"):
        if stale.stem.replace("__", "/", 1) not in {e["fleet"]["repo"] for e in shown.values()}:
            stale.unlink()
    entries = shown

    rows = []
    for repo in sorted(entries, key=str.lower):
        entry = entries[repo]
        slug = entry["fleet"]["slug"]
        doc = {
            "schema": "dibs-replay-fleet-repo/v1",
            "note": "Per-unit touch counts (unit_touches) are left out here to keep the file small; the run artifact holds them.",
            "fleet": entry["fleet"],
            "corpus_summary": entry["corpus_summary"],
            "corpus_counts": entry["corpus_counts"],
            "report": strip_big(entry["report"]) if entry["report"] else None,
        }
        (out / f"{slug}.json").write_text(json.dumps(doc, indent=1, sort_keys=True) + "\n")
        rows.append(repo_row(entry))

    model_entries = [m for m in (model_entry(entries[r]) for r in sorted(entries, key=str.lower)) if m]
    heads = [h for h in (headcount_row(entries[r]) for r in sorted(entries, key=str.lower)) if h]
    replayed = [r for r in rows if r["status"] in ("ok", "incomplete") and r.get("git")]
    tot_eng: dict[str, dict] = {}
    for r in replayed:
        for e, x in (r.get("engines") or {}).get("on_git_conflicted_files", {}).items():
            acc = tot_eng.setdefault(e, {})
            for k, v in x.items():
                acc[k] = acc.get(k, 0) + (v or 0)
    spread = {}
    for grain in ("file", "function"):
        for n in (2, 8):
            ps = [r["collisions"][grain][str(n)]["p"] for r in replayed
                  if r.get("collisions") and str(n) in r["collisions"][grain]]
            if ps:
                spread[f"{grain}:{n}"] = {"min": min(ps), "median": statistics.median(ps), "max": max(ps), "repos": len(ps)}
    extracted = sum(r["git"].get("records", 0) for r in replayed)
    conflicted = sum(r["git"].get("git_conflicted", 0) for r in replayed)
    total = {
        "repos_listed": len(rows) + len(hidden),
        "repos_replayed": len(replayed),
        "repos_dropped": sum(e["fleet"].get("status") == "dropped" for e in hidden.values()),
        "repos_failed": sum(e["fleet"].get("status") in ("failed", "started", None) for e in hidden.values()),
        "repos_counted_only": sum(e["fleet"].get("status") == "counted" for e in hidden.values()),
        "min_merges": 500,
        "merges_in_history": sum(r.get("merges_two_parent_in_history") or 0 for r in replayed),
        "merges_extracted": extracted,
        "git_conflicted": conflicted,
        "git_conflicted_pct": pct(conflicted, extracted),
        "engine_merges_replayed": sum((r.get("engines") or {}).get("merges_replayed") or 0 for r in replayed),
        "git_conflicted_files": sum((r.get("engines") or {}).get("git_conflicted_files") or 0 for r in replayed),
        "engines_on_git_conflicted_files": tot_eng,
        "engine_repos_every_merge": sum(1 for r in replayed if (r.get("engines") or {}).get("every_merge")),
        "engine_repos_partial": {r["repo"]: r["engines"]["coverage"] for r in replayed if r.get("engines") and not r["engines"].get("every_merge")},
        "collision_spread": spread,
    }
    limits = [
        "The engines ran on every merge with a both-changed file where the Engine coverage column says every merge; elsewhere it names the seeded sample or the time-budget prefix that ran. Within the merges replayed, git and dibs ran on every file; mergiraf and weave ran on every file git reported as conflicted and on a seeded 5% of the files git merged cleanly.",
        "An extraction that ran out of its time or disk budget covers the oldest merges of the history only (a prefix in topological order), marked partial in the table. It is a sample of the early history, not of the whole.",
        "git's verdict is what `git merge-tree` in the runner's git version does today with default options, not what happened on the day of the merge.",
        "A clean merge that differs from the maintainer's file may still be correct; the comparison cannot tell a wrong merge from a different valid one.",
        "Collision curves are computed per repository; the spread table does not pool them.",
        "Candidates with fewer than 500 two-parent merges (projects that land changes by rebase or squash) were counted and dropped; the totals give how many, without naming them. Candidates that could not be counted (no commits) are counted as failed.",
    ]
    summary = {
        "schema": "dibs-replay-fleet-summary/v1",
        "runs": run_urls or ([args.run_url] if args.run_url else []),
        "total": total,
        "repositories": model_entries,
        "repos": rows,
        "limits": limits,
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=1, sort_keys=True) + "\n")
    headcount = {
        "schema": "dibs-replay-fleet-headcount/v1",
        "label": "DERIVED from measured pair overlap with the closed form of model/dibs_model/capacity.py. A model quantity, not a measured team size.",
        "definition": "Headcount at theta: the largest number of agents working at once for which the chance that some two of them touch the same unit (file, or function) stays at or below theta. 1 - (1 - q)^(N (N - 1) / 2) <= theta, q the measured pair overlap.",
        "caveat": LOWER_BOUND_CAVEAT,
        "runs": summary["runs"],
        "repositories": heads,
    }
    (out / "headcount.json").write_text(json.dumps(headcount, indent=1, sort_keys=True) + "\n")
    cdoc = conflicts_doc(entries, summary["runs"])
    (out / "conflicts.json").write_text(json.dumps(cdoc, indent=1, sort_keys=True) + "\n")
    write_readme(out / "README.md", summary, heads)
    with open(out / "README.md", "a") as fh:
        fh.write("\n" + "\n".join(conflicts_readme(cdoc)))
    print(f"wrote {len(rows)} repositories to {out}", file=sys.stderr)


if __name__ == "__main__":
    main()
