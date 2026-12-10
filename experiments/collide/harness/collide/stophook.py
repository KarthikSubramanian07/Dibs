"""The Stop hook of every agent in run 2: while more than a minute of the
budget is left, an agent that ends its turn is told to land what is ready
and start the next round. Claude Code runs it with the hook input on
standard input.

A nudge only repeats while it pays: once an agent has ended its turn after
MAX_IDLE_NUDGES nudges in a row with no landing attempt of its own in
between, it is let go. Without that cap an agent with no idea left was
nudged again and again until Claude Code's own block cap ended it, and the
idle turns showed up as wasted spend (the first run-2 cell, set aside as a
pilot).

The harness sets, per agent:
  COLLIDE_DEADLINE    epoch seconds when the budget ends
  COLLIDE_AGENT       the agent's name
  COLLIDE_EVENTS      event logs to count attempts in, os.pathsep separated
                      (the harness's log, and simon's in arms with simon)
  COLLIDE_STOP_STATE  a JSON file the hook keeps its count in

It prints {"decision": "block", "reason": ...} to keep the agent working,
or nothing to let it stop. It uses only the standard library, so it runs as
`python3 -I stophook.py` from any directory.
"""

from __future__ import annotations

import json
import os
import sys
import time

GRACE_S = 60
MAX_IDLE_NUDGES = 2

# Kept equal to cell.NOT_ATTEMPTS (a test checks it); the hook cannot import
# the harness because it runs isolated.
NOT_ATTEMPTS = {"nothing_to_land", "error", "out_of_time"}

KEEP_GOING = (
    "Time is not up: about {left} left. If you have a change that passes the check "
    "and is not landed yet, land it now (land -m \"...\"). Then start the next round with a different "
    "improvement. Keep working until you are stopped."
)


def decide(deadline: float, now: float) -> dict | None:
    """The nudge for the time left, or None when the budget is nearly over."""
    left = deadline - now
    if left <= GRACE_S:
        return None
    minutes = max(1, int(left // 60))
    words = "1 minute is" if minutes == 1 else f"{minutes} minutes are"
    return {"decision": "block", "reason": KEEP_GOING.format(left=words)}


def count_attempts(paths: list[str], agent: str) -> int:
    """Landing attempts by `agent` so far: simon's verdicts and the harness's
    plain landings, the same events the cell's ledger counts."""
    n = 0
    for p in paths:
        try:
            with open(p, encoding="utf-8") as f:
                lines = f.readlines()
        except OSError:
            continue
        for line in lines:
            try:
                e = json.loads(line)
            except ValueError:
                continue  # a line still being written
            if not isinstance(e, dict) or e.get("agent") != agent:
                continue
            t = e.get("type")
            if t in ("land.landed", "land.rejected"):
                n += 1
            elif t == "land.plain" and (e.get("data") or {}).get("reason") not in NOT_ATTEMPTS:
                n += 1
    return n


def step(state: dict, attempts: int, deadline: float, now: float) -> tuple[dict | None, dict]:
    """One Stop event: the hook's answer and its new state.

    state holds `nudges` (how many so far), `attempts` (the count at the last
    nudge) and `idle` (nudges in a row followed by no attempt)."""
    out = decide(deadline, now)
    if out is None:
        return None, state
    nudges = int(state.get("nudges", 0))
    idle = int(state.get("idle", 0))
    if nudges == 0 or attempts > int(state.get("attempts", 0)):
        idle = 0
    else:
        idle += 1
    if idle >= MAX_IDLE_NUDGES:
        return None, {**state, "idle": idle, "released_at": now}
    return out, {"nudges": nudges + 1, "attempts": attempts, "idle": idle}


def main() -> int:
    try:
        sys.stdin.read()
    except OSError:
        pass
    try:
        deadline = float(os.environ.get("COLLIDE_DEADLINE", "0"))
    except ValueError:
        deadline = 0.0
    agent = os.environ.get("COLLIDE_AGENT", "")
    paths = [p for p in os.environ.get("COLLIDE_EVENTS", "").split(os.pathsep) if p]
    state_path = os.environ.get("COLLIDE_STOP_STATE", "")
    state: dict = {}
    if state_path:
        try:
            with open(state_path, encoding="utf-8") as f:
                state = json.load(f)
        except (OSError, ValueError):
            state = {}
    out, new = step(state, count_attempts(paths, agent), deadline, time.time())
    if state_path and new is not state:
        tmp = state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(new, f)
        os.replace(tmp, state_path)
    if out:
        print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
