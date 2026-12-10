#!/usr/bin/env python3
"""Generate manifest.json, the fixed inputs of the lab workload.

usage: gen-manifest.py --repo <clone of git.git> [--out manifest.json]

The workload mirrors the seven units of the OptimizationBench task
git-history-change-summary (https://github.com/replit/optimization-bench,
tag optimbench-v1.0.0) at a scale that runs in seconds on a laptop. The
benchmark uses eleven repositories. The lab uses one: the history of Git
itself, up to the commit the task pins as its source.

Selection is a pure function of that history and SEED. It does not use a
random number generator, so any Python version and any clone that contains
the pinned commit produce the same file.

  units 1 to 3   Prefixes of the benchmark's own public batches for the Git
                 repository. Those are contiguous slices of
                 `git rev-list --topo-order --no-merges <pinned commit>`:
                 positions 0..4095 (Myers patches), 4096..6143 (shortstat)
                 and 6144..8191 (histogram patches).
  units 4 to 6   Non-merge commits from position 8192 on, ordered by
                 sha256(SEED:commit:<id>) and cut into three disjoint slices.
  unit 7         Two-parent merges ordered by sha256(SEED:merge:<id>). For a
                 merge with exactly one merge base, every file that both
                 sides changed to different content gives a triple of blobs
                 (base, ours, theirs). At most PER_MERGE triples per merge.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys

UPSTREAM = "a018953688f1b10bddf91bff8747068f5f4746a4"
SEED = "dibs-lab-1"

# Common arguments of every diff-tree unit, as in the benchmark driver
# (environment/workload/task.py).
DIFF_TREE = ["--no-pager", "-C", "{repository}", "diff-tree", "--stdin", "-r", "--root",
             "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"]
MERGE_FILE = ["merge-file", "-p", "-L", "ours", "-L", "base", "-L", "theirs",
              "ours", "base", "theirs"]

# (unit id, extra arguments, start in topo order or None for the seeded pool, count)
COMMIT_UNITS = [
    ("patch-myers", ["--diff-algorithm=myers", "-p", "--binary", "--full-index"], 0, 1024),
    ("shortstat-myers", ["--diff-algorithm=myers", "--shortstat"], 4096, 1024),
    ("patch-histogram", ["--diff-algorithm=histogram", "-p", "--binary", "--full-index"], 6144, 768),
    ("patch-ignore-all-space", ["--diff-algorithm=myers", "-p", "--ignore-all-space"], None, 512),
    ("patch-patience", ["--diff-algorithm=patience", "-p"], None, 512),
    ("patch-full-context", ["--diff-algorithm=myers", "-p", "-U32767"], None, 512),
]
POOL_START = 8192
TRIPLES = 300
PER_MERGE = 2

ENV = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LC_ALL": "C", "TZ": "UTC",
       "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ATTR_NOSYSTEM": "1",
       "GIT_OPTIONAL_LOCKS": "0", "GIT_NO_REPLACE_OBJECTS": "1"}


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], env=ENV, check=True,
                          stdout=subprocess.PIPE).stdout


def order(label, ids):
    """Seeded order: sort by the hash of seed, label and id."""
    return sorted(ids, key=lambda oid: hashlib.sha256(f"{SEED}:{label}:{oid}".encode()).digest())


def changed(repo, base, tip):
    """Regular files modified between two commits: path -> (old blob, new blob)."""
    raw = git(repo, "diff-tree", "-r", "--no-renames", "--raw", "--no-abbrev", "-z", base, tip)
    fields = raw.split(b"\0")
    result = {}
    for index in range(0, len(fields) - 1, 2):
        old_mode, new_mode, old, new, status = fields[index].decode().lstrip(":").split()
        if status == "M" and old_mode in ("100644", "100755") and new_mode in ("100644", "100755"):
            result[fields[index + 1].decode("utf-8", "surrogateescape")] = (old, new)
    return result


def is_text(repo, cache, oid):
    """Git's own rule: a blob is binary when its first 8000 bytes hold a NUL."""
    if oid not in cache:
        cache[oid] = b"\0" not in git(repo, "cat-file", "blob", oid)[:8000]
    return cache[oid]


def merge_triples(repo):
    lines = git(repo, "rev-list", "--topo-order", "--merges", "--parents", UPSTREAM).decode().split("\n")
    parents = {}
    for line in lines:
        ids = line.split()
        if len(ids) == 3:
            parents[ids[0]] = ids[1:]
    triples, seen, text = [], set(), {}
    for merge in order("merge", parents):
        ours_tip, theirs_tip = parents[merge]
        bases = git(repo, "merge-base", "--all", ours_tip, theirs_tip).decode().split()
        if len(bases) != 1:
            continue
        ours = changed(repo, bases[0], ours_tip)
        theirs = changed(repo, bases[0], theirs_tip)
        taken = 0
        for path in sorted(set(ours) & set(theirs)):
            blobs = (ours[path][0], ours[path][1], theirs[path][1])
            if blobs[1] == blobs[2] or blobs in seen:
                continue
            if not all(is_text(repo, text, oid) for oid in blobs):
                continue
            seen.add(blobs)
            triples.append({"merge": merge, "path": path, "blobs": list(blobs)})
            taken += 1
            if taken == PER_MERGE:
                break
        if len(triples) >= TRIPLES:
            return triples[:TRIPLES]
    raise SystemExit("not enough merge triples in this history")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--repo", required=True, help="clone of git.git that contains the pinned commit")
    parser.add_argument("--out", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "manifest.json"))
    args = parser.parse_args()

    topo = git(args.repo, "rev-list", "--topo-order", "--no-merges", UPSTREAM).decode().split()
    position = {oid: index for index, oid in enumerate(topo)}
    pool = order("commit", topo[POOL_START:])
    units, used, taken = [], set(), 0
    for unit, options, start, count in COMMIT_UNITS:
        if start is None:
            commits = sorted(pool[taken:taken + count], key=position.get)
            taken += count
            selection = (f"{count} non-merge commits from topo-order position {POOL_START} on, "
                         f"chosen by sha256({SEED}:commit:<id>) order, listed in topo order")
        else:
            commits = topo[start:start + count]
            selection = (f"topo-order positions {start}..{start + count - 1}: the first {count} commits "
                         f"of the benchmark's public {unit} batch for the Git repository")
        if len(commits) != count or used & set(commits):
            raise SystemExit(f"unit {unit}: commit lists must be complete and disjoint")
        used |= set(commits)
        units.append({"id": unit, "kind": "diff-tree", "argv": DIFF_TREE + options,
                      "selection": selection, "commits": commits})
    units.append({"id": "merge-file", "kind": "merge-file", "argv": MERGE_FILE,
                  "selection": (f"{TRIPLES} (base, ours, theirs) blob triples from two-parent merges with one "
                                f"merge base, merges in sha256({SEED}:merge:<id>) order, files that both sides "
                                f"changed to different text content, at most {PER_MERGE} per merge"),
                  "triples": merge_triples(args.repo)})

    manifest = {
        "format": "dibs-lab-workload-v1",
        "note": "Generated by gen-manifest.py. Do not edit by hand.",
        "repository": "https://github.com/git/git.git",
        "commit": UPSTREAM,
        "seed": SEED,
        "units": units,
    }
    with open(args.out, "w") as stream:
        json.dump(manifest, stream, indent=1)
        stream.write("\n")
    for unit in units:
        print(f"{unit['id']}: {len(unit.get('commits', unit.get('triples')))} inputs", file=sys.stderr)


if __name__ == "__main__":
    main()
