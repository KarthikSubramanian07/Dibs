"""A scripted stand-in for a coding agent, for `--dry-run`. It calls no model.

It behaves like the real thing in the ways the pipeline cares about, with
real edits to real files:

- It prints a Claude Code style stream-json transcript (init, assistant
  turns with usage, tool results). The token counts are synthetic and the
  run is marked simulated everywhere downstream. It never ends on its own:
  like a run-2 agent it works in rounds until the harness stops it at the
  budget, so it never writes a result line.
- Each round it picks a function in xdiff/ and adds a comment line at the
  top of its body. Agents are paired on purpose so that some edit the same
  function in the first round: agents 0 and 1 share a target, 4 and 5
  share another, and so on.
- In arms with claims, every edit goes through the same PreToolUse hook a
  real agent gets, as the same JSON. A denied edit is reported back as a
  tool result and the agent moves to another function.
- One agent (the "breaker", agent 3 unless told otherwise) writes a line
  that does not compile in its first round, so the check has something to
  catch.
- It lands with the `land` command on its PATH, as a real agent does. When
  a landing is turned down it runs `sync` and lands once more; if that
  fails too it drops the change and starts the next round on the trunk.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import subprocess
import sys
import time
from pathlib import Path

# (primary target per pair, fallback per agent). All are functions in the
# 15 editable files of the lab baseline.
PRIMARY = [
    "xdiff/xprepare.c#fn:xdl_cleanup_records",
    "xdiff/xutils.c#fn:xdl_emit_diffrec",
    "xdiff/xdiffi.c#fn:xdl_recs_cmp",
    "xdiff/xhistogram.c#fn:find_lcs",
    "xdiff/xpatience.c#fn:fill_hashmap",
    "xdiff/xmerge.c#fn:xdl_merge_cmp_lines",
    "xdiff/xemit.c#fn:xdl_get_hunk",
    "xdiff/xprepare.c#fn:xdl_trim_ends",
]
FALLBACK = [
    "xdiff/xprepare.c#fn:xdl_optimize_ctxs",
    "xdiff/xutils.c#fn:xdl_cha_init",
    "xdiff/xdiffi.c#fn:group_next",
    "xdiff/xhistogram.c#fn:scanA",
    "xdiff/xpatience.c#fn:binary_search",
    "xdiff/xmerge.c#fn:is_cr_needed",
    "xdiff/xutils.c#fn:xdl_bogosqrt",
    "xdiff/xdiffi.c#fn:xdl_add_change",
    "xdiff/xemit.c#fn:def_ff",
    "xdiff/xprepare.c#fn:xdl_init_classifier",
    "xdiff/xdiffi.c#fn:group_previous",
    "xdiff/xmerge.c#fn:xdl_cleanup_merge",
    "xdiff/xhistogram.c#fn:fall_back_to_classic_diff",
    "xdiff/xpatience.c#fn:walk_common_sequence",
    "xdiff/xdiffi.c#fn:get_indent",
    "xdiff/xemit.c#fn:get_func_line",
]


def target_for(index: int) -> str:
    # 0,1 -> pair 0; 2 -> pair 1; 3 -> pair 2; 4,5 -> pair 3; 6 -> 4; 7 -> 5
    block, pos = divmod(index, 4)
    slot = block * 3 + (0 if pos <= 1 else pos - 1)
    return PRIMARY[slot % len(PRIMARY)]


class Transcript:
    def __init__(self, model: str, seed: int):
        self.model = model
        self.n = 0
        self.rng = random.Random(seed)
        self.totals = {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}

    def line(self, obj: dict) -> None:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    def init(self, cwd: str) -> None:
        self.line({"type": "system", "subtype": "init", "model": self.model, "cwd": cwd, "synthetic": True})

    def turn(self, text: str) -> None:
        self.n += 1
        usage = {
            "input_tokens": self.rng.randint(400, 1200),
            "output_tokens": self.rng.randint(80, 400),
            "cache_read_input_tokens": self.rng.randint(4000, 12000),
            "cache_creation_input_tokens": self.rng.randint(0, 2000),
        }
        for k, v in usage.items():
            self.totals[k] += v
        self.line({"type": "assistant", "synthetic": True, "message": {"id": f"msg_fake_{self.n}", "model": self.model,
                   "content": [{"type": "text", "text": text}], "usage": usage}})

    def tool_result(self, text: str) -> None:
        self.line({"type": "user", "message": {"content": [{"type": "tool_result", "content": text}]}})

    def result(self, text: str, micro_usd: int) -> None:
        self.line({"type": "result", "subtype": "success", "is_error": False, "synthetic": True, "result": text,
                   "num_turns": self.n, "usage": self.totals, "total_cost_usd": micro_usd / 1e6})


def entity_range(dibs: str, tree: Path, entity: str) -> tuple[int, int]:
    path = entity.split("#", 1)[0]
    out = subprocess.run([dibs, "--json", "index", path], cwd=tree, capture_output=True, text=True, check=True)
    for e in json.loads(out.stdout)["entities"]:
        if e["id"] == entity:
            return e["start_line"], e["end_line"]
    raise SystemExit(f"fake agent: {entity} not found in {path}")


def plan_edit(dibs: str, tree: Path, entity: str, line: str) -> tuple[Path, str, str]:
    """The Edit tool call that inserts `line` after the opening brace of the
    entity's body: (file, old_string, new_string)."""
    path = tree / entity.split("#", 1)[0]
    start, end = entity_range(dibs, tree, entity)
    lines = path.read_text().splitlines(keepends=True)
    brace = next(i for i in range(start - 1, end) if lines[i].rstrip().endswith("{"))
    old = "".join(lines[start - 1 : brace + 2])
    new = "".join(lines[start - 1 : brace + 1]) + line + "\n" + lines[brace + 1]
    return path, old, new


def hook_allows(hook: str, tree: Path, path: Path, old: str, new: str) -> tuple[bool, str]:
    if not hook:
        return True, ""
    call = {"hook_event_name": "PreToolUse", "cwd": str(tree), "tool_name": "Edit",
            "tool_input": {"file_path": str(path), "old_string": old, "new_string": new}}
    proc = subprocess.run(hook, shell=True, input=json.dumps(call), capture_output=True, text=True, cwd=tree)
    text = proc.stdout.strip()
    if not text:
        return True, ""
    decision = json.loads(text).get("hookSpecificOutput", {})
    if decision.get("permissionDecision") == "deny":
        return False, decision.get("permissionDecisionReason", "")
    return True, ""


def dibs_json(dibs: str, tree: Path, *args: str) -> tuple[int, dict]:
    proc = subprocess.run([dibs, "--json", *args], cwd=tree, capture_output=True, text=True)
    try:
        doc = json.loads(proc.stdout.strip().splitlines()[-1]) if proc.stdout.strip() else {}
    except json.JSONDecodeError:
        doc = {"raw": proc.stdout}
    if proc.stderr.strip():
        doc.setdefault("stderr", proc.stderr.strip()[-500:])
    return proc.returncode, doc


def run(cmd: list[str], tree: Path) -> tuple[int, str]:
    proc = subprocess.run(cmd, cwd=tree, capture_output=True, text=True)
    return proc.returncode, (proc.stdout + proc.stderr).strip()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--tree", required=True)
    ap.add_argument("--index", type=int, required=True)
    ap.add_argument("--model", default="fake-model")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--dibs", required=True)
    ap.add_argument("--hook", default="", help="hook command, as in the Claude Code settings")
    ap.add_argument("--breaker", type=int, default=3, help="index of the agent that breaks the build, -1 for none")
    ap.add_argument("--pace", type=float, default=1.0, help="seconds per simulated step")
    ap.add_argument("--rounds", type=int, default=0, help="stop after this many rounds (0: until stopped)")
    args = ap.parse_args(argv)

    tree = Path(args.tree)
    trunk = os.environ.get("COLLIDE_TRUNK", "HEAD")
    rng = random.Random(args.seed * 1000 + args.index)
    t = Transcript(args.model, args.seed * 1000 + args.index)
    t.init(str(tree))
    name = os.environ.get("DIBS_AGENT", f"agent-{args.index}")
    t.turn(f"{name}: reading xdiff to find something to speed up")
    # The second of a pair starts later, so the first one gets there first.
    time.sleep(args.pace * (1 + (2 if args.index % 4 == 1 else 0) + rng.random()))

    r = 0
    while not args.rounds or r < args.rounds:
        if r == 0:
            candidates = [target_for(args.index), FALLBACK[args.index % len(FALLBACK)]]
        else:
            candidates = [FALLBACK[(args.index + 3 * r + k) % len(FALLBACK)] for k in range(3)]
        edited = None
        for entity in candidates:
            marker = f"\t/* {name} round {r}: hoist the loop invariant here (dry run, no behavior change) */"
            if args.index == args.breaker and r == 0:
                marker = f"\tint dibs_dry_run_broken = ; /* {name}: deliberately does not compile */"
            path, old, new = plan_edit(args.dibs, tree, entity, marker)
            t.turn(f"round {r}: editing {entity}")
            ok, reason = hook_allows(args.hook, tree, path, old, new)
            if not ok:
                t.tool_result(reason)
                t.turn("someone else has that function; moving to another one")
                time.sleep(args.pace * 0.5)
                continue
            text = path.read_text()
            if old not in text:
                continue
            path.write_text(text.replace(old, new, 1))
            t.tool_result(f"The file {path} has been updated.")
            edited = entity
            break
        time.sleep(args.pace * (1 + 2 * rng.random()))
        t.turn("ran the quick check (simulated)")
        if edited:
            code, out = run(["land", "-m", f"{name}: {edited.split(':')[-1]} round {r} (dry run)"], tree)
            t.tool_result(out[-2000:])
            if code != 0:
                t.turn("not landed; syncing and landing again")
                scode, sout = run(["sync"], tree)
                t.tool_result(sout[-2000:])
                if scode == 0:
                    code, out = run(["land", "-m", f"{name}: round {r} again after sync (dry run)"], tree)
                    t.tool_result(out[-2000:])
            if code != 0:
                # A model would fix it; the script drops the change and
                # starts the next round on the trunk.
                subprocess.run(["git", "merge", "--abort"], cwd=tree, capture_output=True)
                subprocess.run(["git", "reset", "-q", "--hard", trunk], cwd=tree, capture_output=True)
                t.turn("dropped that change; starting over on the trunk")
            else:
                t.turn(f"landed round {r}")
        r += 1
    t.turn("done")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
