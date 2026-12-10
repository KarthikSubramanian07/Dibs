"""The Stop hook of every agent in run 2: while more than a minute of the
budget is left, an agent that ends its turn is told to land what is ready
and start the next round. Claude Code runs it with the hook input on
standard input; the deadline comes from COLLIDE_DEADLINE (epoch seconds).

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

KEEP_GOING = (
    "Time is not up: about {left} left. If you have a change that passes the check "
    "and is not landed yet, land it now (land -m \"...\"). Then start the next round with a different "
    "improvement. Keep working until you are stopped."
)


def decide(deadline: float, now: float) -> dict | None:
    left = deadline - now
    if left <= GRACE_S:
        return None
    minutes = max(1, int(left // 60))
    words = "1 minute is" if minutes == 1 else f"{minutes} minutes are"
    return {"decision": "block", "reason": KEEP_GOING.format(left=words)}


def main() -> int:
    try:
        sys.stdin.read()
    except OSError:
        pass
    try:
        deadline = float(os.environ.get("COLLIDE_DEADLINE", "0"))
    except ValueError:
        deadline = 0.0
    out = decide(deadline, time.time())
    if out:
        print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
