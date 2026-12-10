# Shared settings and helpers for the xdiff lab scripts.
# Source this file; do not run it.
#
# The lab is a local stand-in for the OptimizationBench task
# "git-history-change-summary" (https://github.com/replit/optimization-bench,
# tag optimbench-v1.0.0). It is not the official judge. See README.md.

# Upstream Git commit pinned by the benchmark task.
LAB_UPSTREAM_COMMIT=a018953688f1b10bddf91bff8747068f5f4746a4
# Tree of the exported source archive of that commit. The benchmark publishes
# the same id as baseline_git_tree in its task.toml.
LAB_SOURCE_TREE=79a1f663a05401ad749f6116a4898e03f2388323
# Source archive named in the benchmark's environment/source.lock.json.
LAB_TARBALL_URL="https://codeload.github.com/git/git/tar.gz/$LAB_UPSTREAM_COMMIT"
LAB_TARBALL_SHA256=898ecd505bcec4390b3b7b2c1882509af3f11f3b62c56147d19f01e2a4e81355
LAB_UPSTREAM_URL=https://github.com/git/git.git

# Identity and date of the single lab baseline commit. Fixed, so the commit id
# is the same in every lab.
LAB_COMMIT_NAME="Dibs Lab"
LAB_COMMIT_EMAIL="lab@dibs.invalid"
LAB_COMMIT_DATE="2000-01-01T00:00:00+0000"
LAB_COMMIT_MESSAGE="git $LAB_UPSTREAM_COMMIT (lab baseline)"
LAB_BASELINE_COMMIT=7542e1c4cd74e997df7846fae116954ed617e83d

# Version metadata baked into every build. Fixed, so a commit in a worktree
# does not change version-def.h and force a relink.
LAB_GIT_VERSION=2.56.0
LAB_GIT_DATE=2000-01-01

# The only files a candidate may change (benchmark release.json, source_policy).
LAB_EDITABLE="xdiff/xdiff.h xdiff/xdiffi.c xdiff/xdiffi.h xdiff/xemit.c xdiff/xemit.h xdiff/xhistogram.c xdiff/xinclude.h xdiff/xmacros.h xdiff/xmerge.c xdiff/xpatience.c xdiff/xprepare.c xdiff/xprepare.h xdiff/xtypes.h xdiff/xutils.c xdiff/xutils.h"
LAB_EDITABLE_MAX_BYTES=2000000

# Upstream test scripts selected by the task instruction.
LAB_TESTS="t4000-diff-format.sh t4002-diff-basic.sh t4033-diff-patience.sh t4048-diff-combined-binary.sh t4050-diff-histogram.sh t4015-diff-whitespace.sh t4055-diff-context.sh t6403-merge-file.sh t6427-diff3-conflict-markers.sh"
LAB_SKIP_TESTS=t4015.129

# Parallelism for make and for the test scripts.
LAB_JOBS=${LAB_JOBS:-4}

LAB_SCRIPTS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

lab_die() {
	echo "lab: $*" >&2
	exit 1
}

lab_say() {
	echo "lab: $*" >&2
}

lab_now_ms() {
	perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'
}

# Free space, in megabytes, of the volume that holds a path.
lab_free_mb() {
	df -Pm "$1" | awk 'NR == 2 { print $4 }'
}

# Git for lab plumbing: the system Git with user and system configuration
# switched off, so results do not depend on the person running the lab.
lab_git() {
	GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git "$@"
}

# Find the lab directory that owns a worktree: the parent of the shared
# repository trunk.git. $DIBS_LAB overrides this, for a tree that is a
# separate clone of the trunk rather than one of its worktrees.
lab_dir_of() {
	local common
	if test -n "${DIBS_LAB:-}"; then
		test -f "$DIBS_LAB/lab.json" || lab_die "DIBS_LAB=$DIBS_LAB is not a lab (no lab.json)"
		(cd "$DIBS_LAB" && pwd -P)
		return
	fi
	common=$(lab_git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) ||
		lab_die "$1 is not a Git worktree"
	common=$(cd "$common" && pwd -P)
	local lab
	lab=$(dirname "$common")
	test -f "$lab/lab.json" || lab_die "$1 does not belong to a lab (no lab.json next to $common)"
	echo "$lab"
}

# Load the build arguments recorded at setup into the array LAB_MAKE_ARGS.
# Every tree in a lab must be built with the same arguments: Git's Makefile
# rebuilds everything when the flags change.
lab_load_make_args() {
	local lab=$1 line
	LAB_MAKE_ARGS=()
	test -f "$lab/make.args" || lab_die "missing $lab/make.args; run setup.sh"
	while IFS= read -r line; do
		test -n "$line" && LAB_MAKE_ARGS+=("$line")
	done <"$lab/make.args"
}

# lab_make <lab> <tree> [make arguments]
lab_make() {
	local lab=$1 tree=$2
	shift 2
	lab_load_make_args "$lab"
	(
		cd "$tree" &&
			GIT_VERSION=$LAB_GIT_VERSION \
				GIT_BUILT_FROM_COMMIT=$(cat "$lab/baseline.commit") \
				GIT_DATE=$LAB_GIT_DATE \
				make -j"$LAB_JOBS" "${LAB_MAKE_ARGS[@]}" "$@"
	)
}

# True when a tree has build outputs to reuse.
lab_is_built() {
	test -x "$1/git" && test -f "$1/GIT-CFLAGS" && test -f "$1/libgit.a"
}
