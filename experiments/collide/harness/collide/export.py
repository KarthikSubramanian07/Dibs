"""Copy finished cells from runs/collide into results/collide, check every
trace of an arm with simon with `simon check-trace`, and write the table of
cells as results/collide/summary.json.

Absolute paths on the machine that ran the cells are rewritten: the
repository root becomes `$REPO` and the home directory `~`, so the results
say nothing about whose machine it was.
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from collide.cell import REPO

TEXT_FILES = ["events.jsonl", "summary.json", "meta.json", "simon-events.jsonl", "receipts.jsonl", "harness.log"]


def git_identity() -> list[tuple[str, str]]:
    """The machine owner's Git name and email, in case one slipped into a
    transcript (agents commit under their own names)."""
    pairs = []
    for key, label in (("user.name", "$GIT_USER"), ("user.email", "$GIT_EMAIL")):
        value = subprocess.run(["git", "config", "--global", key], capture_output=True, text=True).stdout.strip()
        if value:
            pairs.append((value, label))
    return pairs


def scrubber(extra: list[str]):
    home = str(Path.home())
    pairs = [(str(REPO), "$REPO"), (home, "~"), (home.replace("/", "-"), "-~")]
    pairs += [(p, "$TMP") for p in extra if p] + git_identity()
    pairs.sort(key=lambda p: -len(p[0]))

    def scrub(text: str) -> str:
        for old, new in pairs:
            text = text.replace(old, new)
        # The private temporary directory macOS gives each user.
        return re.sub(r"/(?:private/)?(?:var/folders|tmp/claude-\d+)/[^\s\"']*", "$TMP", text)

    return scrub


def check_trace(simon: Path, path: Path) -> dict:
    proc = subprocess.run([str(simon), "check-trace", str(path)], capture_output=True, text=True)
    text = (proc.stdout + proc.stderr).strip()
    return {"ok": proc.returncode == 0, "exit": proc.returncode, "output": text.splitlines()[0] if text else ""}


def cell_row(summary: dict, meta: dict, traces: dict) -> dict:
    """One row of results/collide/summary.json, with the fields the
    experiment reports."""
    bench = summary.get("final_bench") or {}
    cand = ((bench.get("candidate") or {}).get("wall") or {}).get("overall") or {}
    noise = ((bench.get("noise_floor") or {}).get("wall") or {}).get("overall") or {}
    check = summary.get("final_check") or {}
    spent = summary.get("micro_usd_spent") or 0
    wasted = summary.get("micro_usd_wasted") or 0
    tokens = summary.get("tokens") or {}
    wtokens = summary.get("tokens_wasted") or {}
    return {
        "run_id": summary["run_id"],
        "arm": summary["arm"],
        "agents": summary["agents"],
        "model": summary["model"],
        "seed": summary["seed"],
        "simulated": summary.get("simulated", False),
        "budget_s": summary["budget_s"],
        "wall_ms": summary["wall_ms"],
        "aborted": summary.get("aborted"),
        "harness_version": summary.get("harness_version", 1),
        "conflicts": summary["conflicts"],
        "rejected_landings": summary.get("rejected_landings", summary.get("failed_attempts")),
        "rejected_by_reason": summary.get("rejected_by_reason", summary.get("failed_by_reason", {})),
        "failed_attempts": summary.get("failed_attempts"),
        "failed_by_reason": summary.get("failed_by_reason"),
        "landings_per_agent": summary.get("landings_per_agent"),
        "agents_with_unlanded_work_at_end": summary.get("agents_with_unlanded_work_at_end"),
        "micro_usd_wasted_tail": summary.get("micro_usd_wasted_tail"),
        "micro_usd_wasted_redo": summary.get("micro_usd_wasted_redo"),
        "micro_usd_per_landed_change": summary.get("micro_usd_per_landed_change"),
        "hook_totals": summary.get("hook_totals"),
        "stop_hook_blocks": summary.get("stop_hook_blocks"),
        "agents_released_by_stop_hook": summary.get("agents_released_by_stop_hook"),
        "trunk_moved_outside_gate": summary.get("trunk_moved_outside_gate"),
        "agent_wall_ms": [a.get("wall_ms") for a in summary.get("agents_detail", [])],
        "trunk_broken": summary.get("trunk_broken", 0),
        "landed_changes": summary["landed_changes"],
        "agents_with_work_on_trunk": summary.get("agents_with_work_on_trunk"),
        "claim_denials": summary.get("claim_denials", 0),
        "edits_blocked": summary.get("edits_blocked", 0),
        "blocked_ms_total": summary.get("blocked_ms_total", 0),
        "blocked_ms_simon": summary.get("blocked_ms_simon", 0),
        "tokens": tokens,
        "tokens_total": sum(tokens.values()),
        "tokens_wasted": wtokens,
        "tokens_wasted_total": sum(wtokens.values()),
        "micro_usd_spent": spent,
        "micro_usd_wasted": wasted,
        "wasted_share": round(wasted / spent, 4) if spent else None,
        "wasted_rule": meta.get("wasted_rule"),
        "cost_sources": summary.get("cost_sources"),
        "final_trunk": summary.get("final_trunk"),
        "final_trunk_moved": summary.get("final_note") is None,
        "final_build_ok": None if not check else check.get("failed_step") != "build" and check.get("build_ms") is not None,
        "final_tests_ok": None if not check else bool(check.get("ok")),
        "final_check_reason": check.get("reason") if check else summary.get("final_note"),
        "speedup": cand.get("speedup"),
        "speedup_ci95": cand.get("ci95"),
        "noise_floor": noise.get("speedup"),
        "noise_floor_ci95": noise.get("ci95"),
        "bench_verdict": bench.get("verdict"),
        "bench_pairs": bench.get("pairs"),
        "machine_busy": bench.get("machine_busy"),
        "memory": summary.get("memory"),
        "agent_errors": [a["agent"] for a in summary.get("agents_detail", []) if a.get("is_error")],
        "killed_at_budget": [a["agent"] for a in summary.get("agents_detail", []) if a.get("killed_at_budget")],
        "check_trace": traces,
        "claude_version": (meta.get("claude") or {}).get("version"),
        "build": {"repo_commit": meta.get("repo_commit"), "repo_dirty": meta.get("repo_dirty"),
                  "dibs_sha256": (meta.get("dibs") or {}).get("sha256"),
                  "simon_sha256": (meta.get("simon") or {}).get("sha256")},
    }


def export(run_dir: Path, dest: Path, simon: Path, transcripts: bool) -> dict:
    summary = json.loads((run_dir / "summary.json").read_text())
    meta = json.loads((run_dir / "meta.json").read_text())
    out = dest / "cells" / run_dir.name
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    scrub = scrubber([os.environ.get("TMPDIR", "")])
    for name in TEXT_FILES:
        src = run_dir / name
        if src.exists():
            (out / name).write_text(scrub(src.read_text()))
    if transcripts:
        for adir in sorted((run_dir / "agents").iterdir()):
            stream = adir / "stream.jsonl"
            series = adir / "cost_series.json"
            if series.exists():
                (out / f"{adir.name}.cost_series.json").write_text(series.read_text())
            if stream.exists():
                with gzip.open(out / f"{adir.name}.stream.jsonl.gz", "wt", compresslevel=9) as f:
                    f.write(scrub(stream.read_text()))
    traces = {}
    if summary["arm"] != "none":
        traces["events.jsonl"] = check_trace(simon, run_dir / "events.jsonl")
        traces["simon-events.jsonl"] = check_trace(simon, run_dir / "simon-events.jsonl")
    else:
        traces["events.jsonl"] = check_trace(simon, run_dir / "events.jsonl")
    row = cell_row(summary, meta, traces)
    # A cell renamed after it ran (a pilot) keeps its original run_id; the
    # directory says where its files are.
    row["dir"] = f"cells/{run_dir.name}"
    (out / "row.json").write_text(json.dumps(row, indent=2) + "\n")
    return row


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="collide-export", description=__doc__)
    ap.add_argument("runs", nargs="+", type=Path, help="cell directories under runs/collide")
    ap.add_argument("--dest", type=Path, default=REPO / "results" / "collide")
    ap.add_argument("--simon", type=Path, default=REPO / "simon" / "simon")
    ap.add_argument("--no-transcripts", action="store_true", help="leave out the agents' stream-json transcripts")
    args = ap.parse_args(argv)
    rows_path = args.dest / "summary.json"
    doc = json.loads(rows_path.read_text()) if rows_path.exists() else {"cells": []}
    rows = {r.get("dir", r["run_id"]): r for r in doc.get("cells", [])}
    for run in args.runs:
        row = export(run.resolve(), args.dest, args.simon, not args.no_transcripts)
        rows[row["dir"]] = row
        bad = [k for k, v in row["check_trace"].items() if not v["ok"]]
        print(f"{row['dir']}: check-trace {'FAILED on ' + ', '.join(bad) if bad else 'ok'}", file=sys.stderr)
    order = {"none": 0, "claims": 1, "gate": 2, "both": 3}
    doc["cells"] = sorted(rows.values(), key=lambda r: (r["simulated"], r["agents"], r["seed"], order[r["arm"]], r["run_id"]))
    doc["note"] = ("One row per cell. Rows with simulated true come from dry runs with scripted agents and "
                   "made up token counts; they test the pipeline and are not results.")
    args.dest.mkdir(parents=True, exist_ok=True)
    rows_path.write_text(json.dumps(doc, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
