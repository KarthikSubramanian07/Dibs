"""`land` for the arms without a gate (none and claims): sends the agent's
landing request to the cell's harness, which commits the worktree and merges
it into the trunk with plain Git, then prints what happened and what to do
next. The arms with a gate run `dibs land` instead.

Standard library only, run as `python3 -I landclient.py -m "message"`.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="land", description="put your change on the shared trunk")
    ap.add_argument("-m", "--message", required=True, help="one line describing the change")
    ap.add_argument("--json", action="store_true", help="print the answer as JSON")
    args = ap.parse_args(argv)
    url = os.environ.get("COLLIDE_URL")
    agent = os.environ.get("COLLIDE_AGENT")
    if not url or not agent:
        print("land: COLLIDE_URL and COLLIDE_AGENT are not set", file=sys.stderr)
        return 2
    body = json.dumps({"agent": agent, "message": args.message, "cwd": os.getcwd()}).encode()
    req = urllib.request.Request(url + "/land", data=body, method="POST", headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=1800) as resp:
            doc = json.loads(resp.read())
    except urllib.error.HTTPError as e:
        doc = json.loads(e.read() or b"{}")
    except OSError as e:
        print(f"land: cannot reach the landing service: {e}", file=sys.stderr)
        return 2
    print(json.dumps(doc) if args.json else doc.get("text", json.dumps(doc)))
    return 0 if doc.get("landed") else 1


if __name__ == "__main__":
    raise SystemExit(main())
