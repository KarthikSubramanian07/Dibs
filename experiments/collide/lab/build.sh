#!/usr/bin/env bash
# Incremental build of a lab worktree with the lab's recorded arguments.
#
# usage: build.sh <worktree> [make targets]
#
# Use this instead of running make by hand. Git's Makefile rebuilds everything
# when the build flags change, so a plain "make" in a worktree would throw
# away the reused baseline objects and take minutes.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

test $# -ge 1 && test -d "$1" || lab_die "usage: build.sh <worktree> [make targets]"
tree=$(cd "$1" && pwd -P)
shift
lab=$(lab_dir_of "$tree")
if ! lab_is_built "$tree"; then
	python3 "$LAB_SCRIPTS/hydrate.py" --donor "$lab/baseline" --tree "$tree" --baseline "$(cat "$lab/baseline.commit")"
fi
t0=$(lab_now_ms)
lab_make "$lab" "$tree" "$@"
lab_say "build took $(($(lab_now_ms) - t0)) ms"
