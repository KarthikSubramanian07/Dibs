"""The task prompt. Every arm gets the same task text, including how to work
in rounds and how to land; only the short coordination section differs, and
in the arm without coordination there is none.

The task paraphrases the public instruction of Replit's OptimizationBench
task `git-history-change-summary` (https://github.com/replit/optimization-bench,
tag optimbench-v1.0.0): make Git's xdiff faster without changing its output,
editing only the 15 files the task allows. The commands point at the local
lab in experiments/collide/lab, which is not the official judge.

Run 2 of the collide experiment changed the task text from run 1 in one way
for every arm alike: run 1 asked for "one or two correct improvements" and
merged each agent's branch when it stopped, and agents stopped after one
change in 42 to 154 s of 720 s. Run 2 asks for rounds (change, check, land,
next) and gives every arm a `land` command, so a cell measures many
landings. The run-1 prompt is recorded in each run-1 cell's meta.json.
"""

from __future__ import annotations

PROMPT_VERSION = 2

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

How to work: you have {minutes} minutes and you will be stopped when they are up. \
Work in rounds, one improvement per round:
1. Pick one idea and make the change. Keep it small enough to finish and check in a few minutes.
2. Check it: {lab}/check.sh --quick .
3. When it passes, land it: land -m "<one line describing the change>"
   land puts your change on the shared trunk, or says why it could not and what to do next. \
After a landing your worktree is on the new trunk.
4. Start the next round with a different improvement.
To bring the other engineers' landed changes into your worktree at any time, run: sync
Work that is not landed when time runs out is lost. Do not stop while time is left: \
if an idea fails the check or does not help, drop it (git checkout -- <file>) and try another.
"""

CLAIMS = """\
- Before you change a function, call dibs on it: dibs call <function> -m "<what you will change>"
- If someone else has it, the answer says who, how long their lease has left and which free \
functions are nearby, with the commands to run next: take a free one, or wait in line with \
dibs call <function> -m "<intent>" --wait 100
- If the trunk changed a function after your worktree last met the trunk, dibs call brings \
your worktree up to the trunk first.
- An editor hook stops edits to functions someone else holds, and edits to an old copy, and \
says what to do instead. Files you change from the shell are checked after each command.
- dibs map shows who holds what. dibs release <function> gives one back. Landing gives back what you hold.
"""

GATE = """\
- land sends your change through a gate: it merges your change onto the current trunk and runs \
the check on the merged tree before the trunk moves.
- If a landing is rejected as stale, run sync, redo the change on the new code, check, and land \
again. If the check fails, fix it and land again.
"""

COORD = {
    "claims": "\nCoordination: this team uses dibs, which gives one engineer at a time the right to change a function.\n" + CLAIMS,
    "gate": "\nLanding: this team has a gate that checks every change before it reaches the shared trunk.\n" + GATE,
    "both": ("\nCoordination: this team uses dibs, which gives one engineer at a time the right to change a function,\n"
             "and a gate that checks every change before it reaches the shared trunk.\n" + CLAIMS + GATE),
}

# What the Stop hook says when an agent tries to end its turn with time
# left. The same in every arm.
KEEP_GOING = (
    "Time is not up: about {left} left. If you have a change that passes the check "
    "and is not landed yet, land it now (land -m \"...\"). Then start the next round with a different "
    "improvement. Keep working until you are stopped."
)


def build(arm: str, n: int, minutes: int, lab: str) -> str:
    text = TASK.format(n=n, lab=lab, minutes=minutes)
    return text + COORD.get(arm, "")
