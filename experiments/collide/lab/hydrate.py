#!/usr/bin/env python3
"""Make a fresh checkout buildable without a full build.

usage: hydrate.py --donor BUILT_TREE --tree CHECKOUT --baseline COMMIT

A worktree that Git has just checked out has sources and no objects, and a
build from nothing takes minutes. This gives it the build outputs of the
donor tree, which was built from COMMIT, in two steps:

1. Every build output of the donor (every file its .gitignore hides) is
   cloned into the checkout with the same timestamps. On APFS a clone shares
   the data blocks of the original, so this is fast and takes almost no disk
   space. Elsewhere it falls back to a plain copy.
2. Every source file that is byte-identical to COMMIT gets the timestamp its
   twin has in the donor. To make, the checkout then looks exactly like the
   donor: everything is up to date except the files that really differ from
   COMMIT, and only what depends on those is rebuilt.

Outputs that carry the absolute path of the tree they were built in are not
cloned. The first make in the checkout regenerates them.
"""
import argparse
import ctypes
import ctypes.util
import os
import shutil
import subprocess
import sys

# Generated files that embed the build directory, plus leftovers of test runs.
SKIP_PREFIXES = ("bin-wrappers/", "t/test-results/", "t/trash directory", "GIT-BUILD-OPTIONS")
ENV = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_OPTIONAL_LOCKS="0")
CLONE_NOFOLLOW = 1


def git(tree, *args):
    return subprocess.run(["git", "-C", tree, *args], env=ENV, check=True, stdout=subprocess.PIPE).stdout


def names(raw):
    return [name.decode("utf-8", "surrogateescape") for name in raw.split(b"\0") if name]


def load_clonefile():
    """clonefile(2) on macOS, or None where it does not exist."""
    if sys.platform != "darwin":
        return None
    try:
        libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
        function = libc.clonefile
    except (OSError, AttributeError):
        return None
    function.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32]
    function.restype = ctypes.c_int
    return function


def copy_times(source, target):
    status = os.lstat(source)
    os.utime(target, ns=(status.st_atime_ns, status.st_mtime_ns), follow_symlinks=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--donor", required=True)
    parser.add_argument("--tree", required=True)
    parser.add_argument("--baseline", required=True)
    args = parser.parse_args()
    donor, tree = os.path.realpath(args.donor), os.path.realpath(args.tree)
    if donor == tree:
        raise SystemExit("hydrate: donor and tree are the same directory")

    donor_head = git(donor, "rev-parse", "HEAD").decode().strip()
    baseline = git(donor, "rev-parse", args.baseline + "^{commit}").decode().strip()
    if donor_head != baseline or git(donor, "status", "--porcelain", "--untracked-files=no"):
        raise SystemExit("hydrate: donor %s is not a clean checkout of %s" % (donor, baseline))

    # 1. Clone the build outputs.
    clonefile = load_clonefile()
    outputs = [name for name in names(git(donor, "ls-files", "-z", "--others", "--ignored", "--exclude-standard"))
               if not name.startswith(SKIP_PREFIXES)]
    cloned = copied = 0
    made = set()
    for name in outputs:
        source, target = os.path.join(donor, name), os.path.join(tree, name)
        parent = os.path.dirname(target)
        if parent not in made:
            os.makedirs(parent, exist_ok=True)
            made.add(parent)
        if os.path.lexists(target):
            os.remove(target)
        if clonefile is not None and clonefile(os.fsencode(source), os.fsencode(target), CLONE_NOFOLLOW) == 0:
            cloned += 1
        elif os.path.islink(source):
            os.symlink(os.readlink(source), target)
            copied += 1
        else:
            shutil.copy2(source, target)
            copied += 1
        copy_times(source, target)
    # Directories too, even empty ones: the Makefile makes every object depend
    # on each dependency directory (.depend) that does not exist yet.
    listed = names(git(donor, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"))
    for name in listed:
        if name.endswith("/") and not name.startswith(SKIP_PREFIXES):
            os.makedirs(os.path.join(tree, name), exist_ok=True)

    # 2. Give unchanged sources the timestamps they have in the donor.
    changed = set(names(git(tree, "diff", "--name-only", "-z", "--no-renames", baseline)))
    aligned = 0
    for name in names(git(tree, "ls-files", "-z")):
        if name in changed:
            continue
        source, target = os.path.join(donor, name), os.path.join(tree, name)
        if os.path.lexists(source) and os.path.lexists(target):
            copy_times(source, target)
            aligned += 1
    subprocess.run(["git", "-C", tree, "update-index", "-q", "--refresh"], env=ENV, stdout=subprocess.DEVNULL)

    print("hydrate: %d outputs cloned, %d copied, %d sources aligned, %d differ from baseline" % (
        cloned, copied, aligned, len(changed)), file=sys.stderr)


if __name__ == "__main__":
    main()
