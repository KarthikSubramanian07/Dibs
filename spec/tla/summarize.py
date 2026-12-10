#!/usr/bin/env python3
"""Turn the TLC logs of the last ./run.sh into results/tla/summary.json.

    python3 spec/tla/summarize.py [--out results/tla/summary.json]

Reads spec/tla/.out/<config>.log for every configuration listed in run.sh
and records what TLC itself printed: its version, states generated, distinct
states, search depth, wall time, the outcome, and for a violation the
property and the length of the counterexample. Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from datetime import UTC, datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def runs_from_script() -> list[tuple[str, str]]:
    """The (configuration, must show) table of run.sh, read from the script itself."""
    text = (HERE / "run.sh").read_text(encoding="utf-8")
    block = re.search(r"RUNS=\(\n(.*?)\n\)", text, re.S)
    if block is None:
        raise SystemExit("could not find the RUNS table in run.sh")
    return [tuple(m.group(1).split("|")) for m in re.finditer(r'"([^"]+)"', block.group(1))]


def duration_seconds(text: str) -> int | None:
    m = re.search(r"^Finished in (?:(\d+)h )?(?:(\d+)min )?(\d+)s", text, re.M)
    if not m:
        return None
    h, mi, s = (int(g) if g else 0 for g in m.groups())
    return 3600 * h + 60 * mi + s


def parse_log(text: str) -> dict:
    out: dict = {}
    m = re.search(r"^TLC2 Version (\S+) \(rev: (\w+)\)", text, re.M)
    out["tlc_version"] = f"{m.group(1)} (rev {m.group(2)})" if m else None
    m = re.search(r"with (\d+) workers? on (\d+) cores with (\d+)MB heap", text)
    if m:
        out["workers"], out["cores"], out["heap_mb"] = map(int, m.groups())
    counts = re.findall(r"^(\d+) states generated, (\d+) distinct states found", text, re.M)
    if counts:
        out["states_generated"], out["distinct_states"] = map(int, counts[-1])
    m = re.search(r"^The depth of the complete state graph search is (\d+)\.", text, re.M)
    out["depth"] = int(m.group(1)) if m else None
    out["wall_seconds"] = duration_seconds(text)
    if re.search(r"^Model checking completed\. No error has been found\.", text, re.M):
        out["result"] = "ok"
    elif m := re.search(r"^Error: Invariant (\S+) is violated", text, re.M):
        out["result"] = f"invariant:{m.group(1)}"
        out["violated"] = m.group(1)
    elif m := re.search(r"^Error: Temporal property (\S+) was violated", text, re.M):
        out["result"] = f"property:{m.group(1)}"
        out["violated"] = m.group(1)
    else:
        out["result"] = "error"
        out["note"] = "TLC did not finish: no verdict in the log"
    if "violated" in out:
        states = [int(n) for n in re.findall(r"^State (\d+):", text, re.M)]
        # States printed in the counterexample, counting the initial state and,
        # for a liveness violation, the final stuttering state.
        out["trace_states"] = max(states) if states else None
        back = re.search(r"^Back to state (\d+)", text, re.M)
        stutter = re.search(r"^State \d+: Stuttering", text, re.M)
        if back:
            out["trace_ends"] = f"loops back to state {back.group(1)}"
        elif stutter:
            out["trace_ends"] = "stutters forever"
        else:
            out["trace_ends"] = "reaches a state that breaks the invariant"
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--logs", type=Path, default=HERE / ".out")
    ap.add_argument("--out", type=Path, default=ROOT / "results" / "tla" / "summary.json")
    ap.add_argument("--note", action="append", default=[],
                    help="a sentence about this run to record with it (repeatable)")
    args = ap.parse_args()

    configs = []
    failures = 0
    for name, expect in runs_from_script():
        log = args.logs / f"{name}.log"
        cfg = HERE / "models" / f"{name}.cfg"
        entry = {"configuration": name, "must_show": expect}
        if not log.exists():
            entry |= {"result": "missing", "note": f"no log at {log}"}
        else:
            entry |= parse_log(log.read_text(encoding="utf-8", errors="replace"))
            entry["log_modified_utc"] = datetime.fromtimestamp(
                log.stat().st_mtime, UTC
            ).strftime("%Y-%m-%dT%H:%M:%SZ")
        entry["config_sha256"] = hashlib.sha256(cfg.read_bytes()).hexdigest()
        entry["as_expected"] = entry["result"] == expect
        failures += not entry["as_expected"]
        configs.append(entry)

    def git(*a: str) -> str | None:
        try:
            return subprocess.run(["git", *a], cwd=ROOT, capture_output=True, text=True,
                                  check=True).stdout.strip()
        except (OSError, subprocess.CalledProcessError):
            return None

    versions = sorted({c["tlc_version"] for c in configs if c.get("tlc_version")})
    doc = {
        "schema": "dibs-tla/summary/v1",
        "note": "Numbers copied from the TLC logs that spec/tla/run.sh wrote (see run_notes). Wall times "
        "are from a shared 8-core machine under heavy load and vary from run to run.",
        "provenance": {
            "command": "TLC_WORKERS=3 TLC_HEAP_MB=2048 spec/tla/run.sh && "
            "python3 spec/tla/summarize.py",
            "summarized_utc": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "repo_commit": git("rev-parse", "HEAD"),
            "spec_sha256": hashlib.sha256((HERE / "Dibs.tla").read_bytes()).hexdigest(),
            "tla_tools_release": re.search(
                r'TLA_VERSION="([^"]+)"', (HERE / "run.sh").read_text()
            ).group(1),
            "tlc_version_reported": versions,
        },
        "run_notes": args.note,
        "all_as_expected": failures == 0,
        "configurations": configs,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(doc, indent=1) + "\n", encoding="utf-8")
    for c in configs:
        print(f"{c['configuration']:24} {c['result']:28} "
              f"{'ok' if c['as_expected'] else 'UNEXPECTED'}")
    print(f"wrote {args.out}")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
