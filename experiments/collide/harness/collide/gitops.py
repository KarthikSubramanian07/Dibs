"""Git and lab plumbing: the cell's trunk branch, agent worktrees, and the
plain Git merge used by the arms without a gate."""

from __future__ import annotations

import json
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path

HARNESS_IDENTITY = ["-c", "user.name=collide harness", "-c", "user.email=harness@collide.dibs.invalid"]

# The lab's trunk.git carries `* merge=dibs` in info/attributes and simon
# points merge.dibs.driver at the dibs entity merge. Both are shared by every
# worktree, so in run 1 the "plain Git" merges of the none and claims arms
# went through the entity merge too. Run 2 overrides the driver with Git's
# own line merge wherever an arm is meant to use plain Git.
LINE_MERGE_DRIVER = "git merge-file -L ours -L base -L theirs %A %O %B"
LINE_MERGE = ["-c", f"merge.dibs.driver={LINE_MERGE_DRIVER}"]
LINE_MERGE_ENV = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "merge.dibs.driver", "GIT_CONFIG_VALUE_0": LINE_MERGE_DRIVER}


def git(cwd: Path, *args: str, check: bool = True, env: dict | None = None) -> subprocess.CompletedProcess:
    full_env = dict(os.environ)
    full_env.update({"GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"})
    if env:
        full_env.update(env)
    proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, env=full_env)
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed in {cwd}: {proc.stderr.strip()}")
    return proc


def out(cwd: Path, *args: str) -> str:
    return git(cwd, *args).stdout.strip()


@dataclass
class Lab:
    """A lab built by experiments/collide/lab/setup.sh."""

    root: Path
    scripts: Path

    @property
    def trunk_git(self) -> Path:
        return self.root / "trunk.git"

    def baseline_commit(self) -> str:
        return (self.root / "baseline.commit").read_text().strip()

    def info(self) -> dict:
        return json.loads((self.root / "lab.json").read_text())

    def create_branch(self, branch: str, at: str) -> None:
        git(self.trunk_git, "branch", "--force", branch, at)

    def branch_commit(self, branch: str) -> str:
        return out(self.trunk_git, "rev-parse", f"refs/heads/{branch}")

    def new_worktree(self, name: str, from_rev: str, log: Path) -> Path:
        """experiments/collide/lab/new-worktree.sh: a worktree with the
        baseline's build outputs, so the first build is incremental."""
        with log.open("a") as f:
            proc = subprocess.run(
                [str(self.scripts / "new-worktree.sh"), "--lab", str(self.root), "--from", from_rev, name],
                stdout=subprocess.PIPE,
                stderr=f,
                text=True,
            )
        if proc.returncode != 0:
            raise RuntimeError(f"new-worktree.sh {name} failed; see {log}")
        return Path(json.loads(proc.stdout.strip().splitlines()[-1])["worktree"])

    def remove_worktree(self, path: Path, branch: str | None) -> None:
        git(self.trunk_git, "worktree", "remove", "--force", str(path), check=False)
        if branch:
            git(self.trunk_git, "branch", "-D", branch, check=False)

    def check(self, tree: Path, quick: bool, log: Path) -> dict:
        """check.sh; its last stdout line is a JSON verdict."""
        args = [str(self.scripts / "check.sh")] + (["--quick"] if quick else []) + [str(tree)]
        with log.open("a") as f:
            proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=f, text=True)
        try:
            verdict = json.loads(proc.stdout.strip().splitlines()[-1])
        except (IndexError, json.JSONDecodeError):
            verdict = {"ok": False, "reason": f"check.sh exited {proc.returncode} without a verdict"}
        verdict["exit"] = proc.returncode
        return verdict

    def bench(self, tree: Path, runs: int, log: Path) -> dict:
        args = [str(self.scripts / "bench.sh"), "--runs", str(runs), "--out", str(log.with_suffix(".raw.json")), str(tree)]
        with log.open("a") as f:
            proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=f, text=True)
        try:
            result = json.loads(proc.stdout.strip().splitlines()[-1])
        except (IndexError, json.JSONDecodeError):
            result = {"error": f"bench.sh exited {proc.returncode} without a result; see {log}"}
        result["exit"] = proc.returncode
        return result


def dirty(tree: Path) -> bool:
    return bool(out(tree, "status", "--porcelain"))


def abort_unfinished_merge(tree: Path) -> list[str]:
    """If the agent left a merge with conflicts, abort it so conflict markers
    are never committed. Returns the files that were in conflict."""
    unmerged = out(tree, "diff", "--name-only", "--diff-filter=U").splitlines()
    if unmerged:
        git(tree, "merge", "--abort", check=False)
    return unmerged


def commit_all(tree: Path, agent: str, message: str) -> bool:
    """Commit whatever the agent left in its worktree. Returns whether a
    commit was made."""
    abort_unfinished_merge(tree)
    if not dirty(tree):
        return False
    git(tree, "add", "-A")
    git(tree, "-c", f"user.name={agent}", "-c", f"user.email={agent}@agents.dibs.invalid", "commit", "-q", "--no-verify", "-m", message)
    return True


def ahead_of(tree: Path, base: str) -> int:
    return int(out(tree, "rev-list", "--count", f"{base}..HEAD"))


@dataclass
class MergeResult:
    status: str  # "clean", "conflict", "check_failed", "no_change"
    trunk_before: str
    trunk_after: str
    files: list[str]
    check: dict | None = None
    reverted_by: str | None = None


def plain_merge(lab: Lab, merger: Path, trunk_branch: str, branch: str, check_quick: bool | None, log: Path) -> MergeResult:
    """Merge an agent branch into the cell trunk the way a team without
    coordination would: `git merge`; a conflict abandons the branch; a clean
    merge goes onto the trunk and then the check runs on it; if the check
    fails the merge is reverted with a revert commit.

    `merger` is a worktree used only for this. `check_quick` None means no
    check at all."""
    before = lab.branch_commit(trunk_branch)
    git(merger, "checkout", "-q", "--detach", before)
    git(merger, "reset", "-q", "--hard", before)
    files = out(merger, "diff", "--name-only", f"{before}...{branch}").splitlines()
    if not files:
        return MergeResult("no_change", before, before, [])
    proc = git(merger, *HARNESS_IDENTITY, *LINE_MERGE, "merge", "--no-ff", "--no-edit", "-m", f"Merge {branch}", branch, check=False)
    if proc.returncode != 0:
        conflicted = out(merger, "diff", "--name-only", "--diff-filter=U").splitlines()
        git(merger, "merge", "--abort", check=False)
        git(merger, "reset", "-q", "--hard", before)
        return MergeResult("conflict", before, before, conflicted or files)
    merged = out(merger, "rev-parse", "HEAD")
    git(lab.trunk_git, "update-ref", f"refs/heads/{trunk_branch}", merged, before)
    if check_quick is None:
        return MergeResult("clean", before, merged, files, {"ok": True, "skipped": True})
    verdict = lab.check(merger, check_quick, log)
    if verdict.get("ok"):
        return MergeResult("clean", before, merged, files, verdict)
    git(merger, *HARNESS_IDENTITY, "revert", "--no-edit", "-m", "1", merged)
    reverted = out(merger, "rev-parse", "HEAD")
    git(lab.trunk_git, "update-ref", f"refs/heads/{trunk_branch}", reverted, merged)
    return MergeResult("check_failed", before, reverted, files, verdict, reverted_by=reverted)


def reapply_after_revert(tree: Path, change_base: str, change_head: str, trunk: str) -> bool:
    """After the harness reverted an agent's landing, put the agent's
    worktree on the new trunk with its change back as uncommitted edits, so
    that it can fix the change and land it again (merging the old commits
    again would bring nothing: Git counts them as merged already). Returns
    whether the change applied without conflicts."""
    patch = git(tree, "diff", "--binary", change_base, change_head).stdout
    git(tree, "reset", "-q", "--hard", trunk)
    if not patch.strip():
        return True
    proc = subprocess.run(["git", "apply", "--3way", "-"], cwd=tree, input=patch, capture_output=True, text=True)
    return proc.returncode == 0
