#!/usr/bin/env bash
# Create a worktree of the lab trunk that is ready to build incrementally.
#
# usage: new-worktree.sh [--lab <lab-dir>] [--from <revision>] <name>
#
# Creates <lab-dir>/wt/<name> on a new branch agent/<name>, starting at the
# trunk (or at <revision>). The build outputs of the pristine baseline tree
# are cloned into it, so the first make compiles nothing and an edit to one
# xdiff file rebuilds in seconds. Prints one JSON line with the path and the
# measured timings.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

lab=${DIBS_LAB:-}
from=trunk
name=
while test $# -gt 0; do
	case "$1" in
	--lab) lab=$2; shift 2 ;;
	--from) from=$2; shift 2 ;;
	-h | --help) sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
	-*) lab_die "unknown option $1" ;;
	*) name=$1; shift ;;
	esac
done
test -n "$name" || lab_die "usage: new-worktree.sh [--lab <lab-dir>] [--from <revision>] <name>"
case "$name" in
*[!A-Za-z0-9._-]* | .* | -*) lab_die "name may only use letters, digits, dot, dash and underscore" ;;
esac
test -n "$lab" || lab="$LAB_SCRIPTS/../../../runs/lab"
test -f "$lab/lab.json" || lab_die "no lab at $lab; run setup.sh first"
lab=$(cd "$lab" && pwd -P)

tree="$lab/wt/$name"
branch="agent/$name"
test ! -e "$tree" || lab_die "$tree already exists"
baseline=$(cat "$lab/baseline.commit")

t0=$(lab_now_ms)
lab_git --git-dir="$lab/trunk.git" worktree add --quiet -b "$branch" "$tree" "$from" ||
	lab_die "could not create worktree $tree on branch $branch"
t1=$(lab_now_ms)

python3 "$LAB_SCRIPTS/hydrate.py" --donor "$lab/baseline" --tree "$tree" --baseline "$baseline"
t2=$(lab_now_ms)

# Settle: regenerate the few outputs that carry the absolute path of the
# tree, and rebuild whatever differs from the baseline when the trunk has
# moved on. Compiles nothing when the trunk is still the baseline.
log="$lab/logs/new-worktree-$name.log"
lab_make "$lab" "$tree" >"$log" 2>&1 || lab_die "settling build failed; see $log"
t3=$(lab_now_ms)
compiled=$(grep -c '^ *CC ' "$log" || true)

# Proof that the tree is now up to date: a second make has nothing to do.
lab_make "$lab" "$tree" >"$log.noop" 2>&1 || lab_die "second make failed; see $log.noop"
t4=$(lab_now_ms)
if grep -Eq '^ *(CC|LINK|AR|GEN|BUILTIN) ' "$log.noop"; then
	lab_die "worktree is not up to date after settling; see $log.noop"
fi
rm -f "$log.noop"

lab_say "worktree $tree on branch $branch (checkout $((t1 - t0)) ms, clone outputs $((t2 - t1)) ms, settle $((t3 - t2)) ms with $compiled files compiled, no-op make $((t4 - t3)) ms)"
printf '{"worktree":"%s","branch":"%s","checkout_ms":%d,"hydrate_ms":%d,"settle_ms":%d,"compiled":%d,"noop_make_ms":%d}\n' \
	"$tree" "$branch" $((t1 - t0)) $((t2 - t1)) $((t3 - t2)) "$compiled" $((t4 - t3))
