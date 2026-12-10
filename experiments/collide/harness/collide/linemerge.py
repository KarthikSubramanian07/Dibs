"""Replay the plain merges of finished `none` and `claims` cells with Git's
own line merge.

The lab repository (runs/lab/trunk.git) carries `* merge=dibs` in
info/attributes and a `merge.dibs.driver` in its config, and every worktree
shares both. So the harness's "plain `git merge`" in the `none` and `claims`
arms went through the DIBS entity merge driver, not Git's line merge.

This module takes each such cell's agent commits and merges them again, in
the order the cell merged them, in two ways:

- `entity`: in a scratch repository with the same attributes and driver.
  This should reproduce what the cell recorded and is the check that the
  replay is faithful.
- `line`: in a scratch repository with no attributes, so Git's line merge
  decides.

Both use `git merge-tree --write-tree`, starting from the cell's base, and
a conflicting merge leaves the trunk where it was, as in the cell. The
check the cell ran after each clean merge is not run again (no plain merge
in any cell failed it).

    python -m collide.linemerge RUN_DIR... [--out results/collide/line_merge_replay.json]
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from collide.cell import REPO

LAB = REPO / "runs" / "lab" / "trunk.git"


def git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    proc = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True)
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {proc.stderr.strip()}")
    return proc


def scratch(lab: Path, where: Path, entity: bool) -> Path:
    """A bare repository that sees every object of the lab (alternates), with
    or without the entity merge driver."""
    path = where / ("entity.git" if entity else "line.git")
    git(where, "init", "-q", "--bare", str(path))
    (path / "objects" / "info").mkdir(parents=True, exist_ok=True)
    (path / "objects" / "info" / "alternates").write_text(str(lab / "objects") + "\n")
    info = path / "info"
    info.mkdir(exist_ok=True)
    attributes = info / "attributes"
    if entity:
        shutil.copy(lab / "info" / "attributes", attributes)
        for key in ("merge.dibs.name", "merge.dibs.driver"):
            value = git(lab, "config", "--get", key, check=False).stdout.strip()
            if value:
                git(path, "config", key, value)
    elif attributes.exists():
        attributes.unlink()
    return path


def unreachable_commits(lab: Path) -> list[str]:
    out = git(lab, "fsck", "--unreachable", "--no-reflogs", check=False).stdout
    return [line.split()[2] for line in out.splitlines() if line.startswith("unreachable commit")]


def commit_info(repo: Path, sha: str) -> dict:
    fmt = git(repo, "log", "-1", "--format=%H%x00%ae%x00%ct%x00%P%x00%s", sha).stdout.strip().split("\x00")
    return {"sha": fmt[0], "email": fmt[1], "time": int(fmt[2]), "parents": fmt[3].split(), "subject": fmt[4]}


def agent_tips(lab: Path, run_dir: Path, events: list[dict], candidates: list[dict]) -> dict[str, str]:
    """The commit each merging agent offered. A clean merge names it as the
    second parent of the merge commit on the cell trunk; an agent whose
    merge stopped is found among the lab's unreachable commits by its
    author address and the cell's time window."""
    meta = json.loads((run_dir / "meta.json").read_text())
    trunk_branch = f"cell/{meta['run_id']}"
    tips: dict[str, str] = {}
    log = git(lab, "log", "--merges", "--format=%H %P%x00%s", trunk_branch).stdout
    for line in log.splitlines():
        head, subject = line.split("\x00", 1)
        parts = head.split()
        if subject.startswith("Merge agent/") and len(parts) >= 3:
            agent = subject.rsplit("-", 1)[-1]
            tips[agent] = parts[2]
    start = parse_ts(meta["started"])
    end = parse_ts(meta["ended"]) + 60
    for ev in events:
        agent = ev["agent"]
        if agent in tips:
            continue
        # Scripted agents of dry runs, possibly from other work sharing the
        # lab, use the same author addresses; their subjects say so.
        mine = [c for c in candidates
                if c["email"] == f"{agent}@agents.dibs.invalid" and start <= c["time"] <= end
                and "(dry run)" not in c["subject"]]
        parents = {p for c in mine for p in c["parents"]}
        heads = [c["sha"] for c in mine if c["sha"] not in parents]
        if len(heads) != 1:
            raise RuntimeError(f"{meta['run_id']}: {agent}: expected one head commit, found {heads}")
        tips[agent] = heads[0]
    return tips


def parse_ts(text: str) -> int:
    from datetime import datetime
    return int(datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp())


def replay(repo: Path, base: str, order: list[tuple[str, str]]) -> list[dict]:
    trunk = base
    steps = []
    for agent, tip in order:
        proc = git(repo, "merge-tree", "--write-tree", "--name-only", "--no-messages", trunk, tip, check=False)
        lines = proc.stdout.strip().splitlines()
        if proc.returncode == 0:
            tree = lines[0]
            trunk = git(repo, "commit-tree", tree, "-p", trunk, "-p", tip, "-m", f"replay merge of {agent}").stdout.strip()
            steps.append({"agent": agent, "status": "clean"})
        elif proc.returncode == 1:
            steps.append({"agent": agent, "status": "conflict", "files": lines[1:]})
        else:
            raise RuntimeError(f"merge-tree failed for {agent}: {proc.stderr.strip()}")
    return steps


def replay_cell(run_dir: Path, lab: Path, repos: dict[str, Path], candidates: list[dict]) -> dict:
    summary = json.loads((run_dir / "summary.json").read_text())
    evs = [json.loads(l) for l in (run_dir / "events.jsonl").read_text().splitlines() if l.strip()]
    merges = [e for e in evs if e.get("type") in ("merge.clean", "merge.conflict")
              and (e.get("data") or {}).get("stage") != "final sync"]
    merges.sort(key=lambda e: e.get("seq", 0))
    tips = agent_tips(lab, run_dir, merges, candidates)
    order = [(e["agent"], tips[e["agent"]]) for e in merges]
    base = "7542e1c4cd74e997df7846fae116954ed617e83d"
    first = (merges[0].get("data") or {}) if merges else {}
    base = first.get("trunk") or first.get("trunk_before") or base
    measured = [{"agent": e["agent"], "status": e["type"].split(".")[1]} for e in merges]
    entity = replay(repos["entity"], base, order)
    line = replay(repos["line"], base, order)
    count = lambda steps: sum(1 for s in steps if s["status"] == "conflict")
    lost = lambda steps: sorted(s["agent"] for s in steps if s["status"] == "conflict")
    return {
        "run_id": summary["run_id"],
        "arm": summary["arm"],
        "agents": summary["agents"],
        "seed": summary["seed"],
        "base": base,
        "order": [a for a, _ in order],
        "tips": dict(order),
        "measured_conflicts": count(measured),
        "entity_replay_conflicts": count(entity),
        "entity_replay_matches_measured": [s["status"] for s in entity] == [m["status"] for m in measured],
        "line_merge_conflicts": count(line),
        "line_merge_lost_agents": lost(line),
        "measured": measured,
        "entity_replay": entity,
        "line_merge": line,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="collide-linemerge", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("runs", nargs="+", type=Path)
    ap.add_argument("--lab", type=Path, default=LAB)
    ap.add_argument("--out", type=Path, default=REPO / "results" / "collide" / "line_merge_replay.json")
    args = ap.parse_args(argv)
    lab = args.lab.resolve()
    candidates = [commit_info(lab, c) for c in unreachable_commits(lab)]
    cells = []
    with tempfile.TemporaryDirectory() as tmp:
        where = Path(tmp)
        repos = {"entity": scratch(lab, where, True), "line": scratch(lab, where, False)}
        for run in args.runs:
            row = replay_cell(run.resolve(), lab, repos, candidates)
            cells.append(row)
            print(f"{row['run_id']}: measured {row['measured_conflicts']}, entity replay "
                  f"{row['entity_replay_conflicts']} (matches: {row['entity_replay_matches_measured']}), "
                  f"line merge {row['line_merge_conflicts']}", file=sys.stderr)
    doc = {
        "schema": "dibs-collide/line-merge-replay/v1",
        "why": ("The lab repository routes every merge through the DIBS entity merge driver "
                "(info/attributes '* merge=dibs'), so the plain merges of the none and claims arms "
                "were entity merges. This replays each cell's agent commits in the cell's merge order "
                "with the driver (to check the replay) and with Git's line merge."),
        "method": ("git merge-tree --write-tree in two scratch repositories that share the lab's "
                   "objects, one with the lab's attributes and driver, one with no attributes. "
                   "A conflicting merge leaves the trunk unchanged. The post-merge check is not rerun."),
        "command": "python -m collide.linemerge " + " ".join(f"runs/collide/{r.name}" for r in args.runs),
        "cells": cells,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(doc, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
