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
import json
import os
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
            "merges_replayed": m.get("merges"),
            "merges_complete": m.get("complete"),
            "merges_git_conflicted": m.get("complete_git_conflicted"),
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


def write_readme(path: Path, summary: dict) -> None:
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
    L.append(f"- Repositories in the list: {t['repos_listed']}; replayed: {t['repos_replayed']}; dropped: {t['repos_dropped']}; failed or unfinished: {t['repos_failed']}.")
    L.append(f"- Two-parent merges in the histories of the replayed repositories: {fmt_n(t['merges_in_history'])}.")
    L.append(f"- Merges extracted and given git's verdict: {fmt_n(t['merges_extracted'])} ({fmt_n(t['git_conflicted'])} conflicted under git, {t['git_conflicted_pct']}%).")
    L.append(f"- Merges replayed through the engines (seeded samples, not every merge): {fmt_n(t['engine_merges_replayed'])}, holding {fmt_n(t['git_conflicted_files'])} files that git reported as conflicted.")
    for e in ENGINES:
        r = t["engines_on_git_conflicted_files"].get(e)
        if r:
            L.append(
                f"- {e}: on git-conflicted files, clean on {fmt_n(r['clean'])}, of which "
                f"{fmt_n(r['clean_matches_maintainer_ws'])} match what the maintainer committed "
                f"(whitespace ignored) and {fmt_n(r['clean_differs_from_maintainer'])} differ from it."
            )
    L.append("")
    L.append("## Per repository\n")
    L.append("| Repository | Status | Two-parent merges in history | Extracted | Conflicted under git | Engine sample (merges) | Run |")
    L.append("| --- | --- | ---: | ---: | ---: | ---: | --- |")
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
            f"{fmt_n(e.get('merges_replayed'))} | {run} |"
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
    run_urls = []
    for run in args.run:
        url = download(run, tmp)
        run_urls.append(url)
        sources.append((tmp / run, url))

    entries: dict[str, dict] = {}
    for root, url in sources:
        for art in sorted(p for p in root.iterdir() if p.is_dir()):
            entry = load_dir(art, url)
            if not entry:
                continue
            repo = entry["fleet"]["repo"]
            old = entries.get(repo)
            new_rank = RANK.get(entry["fleet"].get("status"), 0)
            if old is None or new_rank >= RANK.get(old["fleet"].get("status"), 0):
                entries[repo] = entry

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
        "repos_listed": len(rows),
        "repos_replayed": len(replayed),
        "repos_dropped": sum(r["status"] == "dropped" for r in rows),
        "repos_failed": sum(r["status"] in ("failed", "started", None) for r in rows),
        "repos_counted_only": sum(r["status"] == "counted" for r in rows),
        "merges_in_history": sum(r.get("merges_two_parent_in_history") or 0 for r in replayed),
        "merges_extracted": extracted,
        "git_conflicted": conflicted,
        "git_conflicted_pct": pct(conflicted, extracted),
        "engine_merges_replayed": sum((r.get("engines") or {}).get("merges_replayed") or 0 for r in replayed),
        "git_conflicted_files": sum((r.get("engines") or {}).get("git_conflicted_files") or 0 for r in replayed),
        "engines_on_git_conflicted_files": tot_eng,
        "collision_spread": spread,
    }
    limits = [
        "The engines ran on a seeded sample of each repository's merges with both-changed files, not on every merge. mergiraf and weave ran on every file git reported as conflicted and on 5% of the files git merged cleanly; git and dibs ran on every file of the sample.",
        "An extraction that ran out of its time or disk budget covers the oldest merges of the history only (a prefix in topological order), marked partial in the table. It is a sample of the early history, not of the whole.",
        "git's verdict is what `git merge-tree` in the runner's git version does today with default options, not what happened on the day of the merge.",
        "A clean merge that differs from the maintainer's file may still be correct; the comparison cannot tell a wrong merge from a different valid one.",
        "Collision curves are computed per repository; the spread table does not pool them.",
        "Repositories dropped for having too few merges, and why, are listed in the per-repository table.",
    ]
    summary = {
        "schema": "dibs-replay-fleet-summary/v1",
        "runs": run_urls or ([args.run_url] if args.run_url else []),
        "total": total,
        "repos": rows,
        "limits": limits,
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=1, sort_keys=True) + "\n")
    write_readme(out / "README.md", summary)
    print(f"wrote {len(rows)} repositories to {out}", file=sys.stderr)


if __name__ == "__main__":
    main()
