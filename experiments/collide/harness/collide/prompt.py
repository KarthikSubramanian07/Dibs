"""The task prompt. Every arm gets the same task text; only the short
coordination section differs, and in the arm without coordination there is
none.

The task paraphrases the public instruction of Replit's OptimizationBench
task `git-history-change-summary` (https://github.com/replit/optimization-bench,
tag optimbench-v1.0.0): make Git's xdiff faster without changing its output,
editing only the 15 files the task allows. The commands point at the local
lab in experiments/collide/lab, which is not the official judge.
"""

from __future__ import annotations

TASK = """\
You are one of {n} engineers working at the same time on the same Git source tree. \
Your working directory is your own Git worktree on your own branch.

Goal: make Git's diff and merge machinery (the xdiff/ directory) faster without changing \
any output byte. The workload runs `git diff-tree` with the myers, histogram, patience, \
ignore-all-space and full-context options and `git merge-file` over real history.

Rules:
- Edit only these 15 files: xdiff/xdiff.h xdiffi.c xdiffi.h xemit.c xemit.h xhistogram.c \
xinclude.h xmacros.h xmerge.c xpatience.c xprepare.c xprepare.h xtypes.h xutils.c xutils.h. \
Do not add, remove or rename files, and do not leave scratch files in the worktree.
- Output must stay byte for byte identical.
- Check your tree with: {lab}/check.sh --quick .   (build plus golden outputs, about a minute)
- Measure with: {lab}/bench.sh --runs 3 --no-aa .   (several minutes; use sparingly)
- Do not run a bare `make`; use {lab}/build.sh . to build.

You have {minutes} minutes, and you will be stopped when they are up, so use them. \
Find where the time goes, make a change, check it, and if it fails or does not help, \
try another idea. Stopping early with no change that passes the check is the worst \
outcome; there is always something worth trying in this code. Prefer one or two correct \
improvements over many risky ones. {finish}
"""

FINISH_PLAIN = "When you are done, stop; your branch will be merged for you."

COORD = {
    "claims": """\

Coordination: this team uses dibs, which gives one engineer at a time the right to change a function.
- Before you change a function, call dibs on it: dibs call <function> -m "<what you will change>"
- If you are denied, do not wait: the answer names who has it and lists free functions nearby. Pick other work.
- Edits to functions someone else holds are blocked by an editor hook that explains why. Editing a free function claims it for you.
- Files you change from the shell are checked after each command; if you changed something someone else holds, you will be asked to undo it.
- dibs map shows who holds what. dibs release <function> gives one back when you change your mind.
""",
    "gate": """\

Landing: this team has a gate that checks every change before it reaches the shared trunk.
- When a change is ready, run: dibs land -m "<one line describing the change>"   (it commits for you)
- If it is rejected as stale or conflicting, run dibs sync, redo the change on the new code, and land again.
- If the check fails, fix it and land again. Land each finished improvement; do not hold work back.
""",
    "both": """\

Coordination: this team uses dibs, which gives one engineer at a time the right to change a function,
and a gate that checks every change before it reaches the shared trunk.
- Before you change a function, call dibs on it: dibs call <function> -m "<what you will change>"
- If you are denied, do not wait: the answer names who has it and lists free functions nearby. Pick other work.
- Edits to functions someone else holds are blocked by an editor hook that explains why. Editing a free function claims it for you.
- Files you change from the shell are checked after each command; if you changed something someone else holds, you will be asked to undo it.
- When a change is ready, run: dibs land -m "<one line>"   (commits for you, checks, and gives your dibs back)
- If it is rejected as stale, run dibs sync and redo the change on the new code. dibs map shows who holds what.
""",
}

FINISH_LAND = "Land your work before your time runs out; work that is not landed is lost."


def build(arm: str, n: int, minutes: int, lab: str) -> str:
    finish = FINISH_LAND if arm in ("gate", "both") else FINISH_PLAIN
    text = TASK.format(n=n, lab=lab, minutes=minutes, finish=finish)
    return text + COORD.get(arm, "")
