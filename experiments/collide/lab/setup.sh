#!/usr/bin/env bash
# Create the xdiff lab: pinned Git source as a one-commit trunk, a pristine
# build, the fixed workload inputs, golden outputs and pristine test outcomes.
#
# usage: setup.sh [--source <git.git clone>] [--tarball] [--fresh]
#                 [--until <stage>] [<lab-dir>]
#
#   <lab-dir>   where to build the lab (default: <repository>/runs/lab)
#   --source    a full clone of git.git to read history from. It is never
#               written to. Also taken from $LAB_GIT_SOURCE. Without it the
#               history is cloned from the public upstream.
#   --tarball   take the source tree from the archive the benchmark pins
#               (downloaded, sha256 checked) instead of exporting it from
#               history. Both give the same tree, and setup checks its id.
#   --fresh     delete an existing lab at <lab-dir> first
#   --until     stop after a stage: inputs-repo, trunk, build, inputs,
#               golden or tests
#
# Stages are resumable: a rerun skips what is already done.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

source_repo=${LAB_GIT_SOURCE:-}
fresh=0
tarball=0
until=
lab=
while test $# -gt 0; do
	case "$1" in
	--source) source_repo=$2; shift 2 ;;
	--fresh) fresh=1; shift ;;
	--tarball) tarball=1; shift ;;
	--until) until=$2; shift 2 ;;
	-h | --help) sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
	-*) lab_die "unknown option $1" ;;
	*) lab=$1; shift ;;
	esac
done
test -n "$lab" || lab="$LAB_SCRIPTS/../../../runs/lab"

for tool in git make cc python3 perl shasum tar curl; do
	command -v "$tool" >/dev/null || lab_die "missing required tool: $tool"
done

if test -e "$lab" && test "$fresh" = 1; then
	# Only ever delete something that is recognisably a lab.
	test -f "$lab/lab.json" || test -d "$lab/.stage" ||
		lab_die "$lab exists and does not look like a lab; not deleting it"
	lab_say "removing existing lab at $lab"
	if test -d "$lab/trunk.git"; then
		lab_git -C "$lab/trunk.git" worktree prune 2>/dev/null || true
	fi
	chmod -R u+w "$lab" 2>/dev/null || true
	rm -rf "$lab"
fi
mkdir -p "$lab"
lab=$(cd "$lab" && pwd -P)
mkdir -p "$lab/.stage" "$lab/tmp" "$lab/logs" "$lab/wt"

free_mb=$(lab_free_mb "$lab")
test "$free_mb" -ge 3000 || lab_die "only ${free_mb} MB free at $lab; the lab needs about 3000 MB of headroom"
lab_say "lab directory $lab (${free_mb} MB free)"

setup_start=$(lab_now_ms)
done_stage() { test -f "$lab/.stage/$1"; }
mark_stage() { date -u +%Y-%m-%dT%H:%M:%SZ >"$lab/.stage/$1"; }
record_ms() { echo "$2" >"$lab/.stage/$1.ms"; }
stage_ms() { cat "$lab/.stage/$1.ms" 2>/dev/null || echo 0; }
stop_after() {
	if test "$until" = "$1"; then
		lab_say "stopping after stage $1 as asked; rerun without --until to finish"
		exit 0
	fi
}

# --- 1. input history -------------------------------------------------------
# A shared clone borrows the objects of the source clone through
# objects/info/alternates, so the source is never written to. The checkout
# matters: Git reads .gitattributes from it (for example "*.[ch] diff=cpp"),
# as it does in the benchmark's checked-out input repositories.
if ! done_stage inputs-repo; then
	t0=$(lab_now_ms)
	rm -rf "$lab/inputs/git"
	mkdir -p "$lab/inputs"
	if test -n "$source_repo"; then
		test -d "$source_repo" || lab_die "source repository $source_repo not found"
		source_repo=$(cd "$source_repo" && pwd -P)
		lab_say "sharing history from $source_repo"
		lab_git clone --quiet --shared --no-checkout "$source_repo" "$lab/inputs/git"
	else
		lab_say "no --source given; cloning $LAB_UPSTREAM_URL (about 300 MB)"
		lab_git clone --quiet --no-checkout "$LAB_UPSTREAM_URL" "$lab/inputs/git"
	fi
	if ! lab_git -C "$lab/inputs/git" cat-file -e "$LAB_UPSTREAM_COMMIT^{commit}" 2>/dev/null; then
		# The workload reads history up to the pinned commit, so a source
		# clone that stops short of it gets the rest from upstream. The fetch
		# writes into the lab's clone only.
		lab_say "pinned commit is not in the source; fetching it from $LAB_UPSTREAM_URL"
		lab_git -C "$lab/inputs/git" fetch --quiet "$LAB_UPSTREAM_URL" "$LAB_UPSTREAM_COMMIT" ||
			lab_die "could not fetch commit $LAB_UPSTREAM_COMMIT; the workload needs its history"
	fi
	lab_git -C "$lab/inputs/git" -c advice.detachedHead=false checkout --quiet --detach "$LAB_UPSTREAM_COMMIT"
	record_ms inputs-repo $(($(lab_now_ms) - t0))
	mark_stage inputs-repo
fi
stop_after inputs-repo

# --- 2. trunk repository with the pinned source as its only commit ----------
if ! done_stage trunk; then
	t0=$(lab_now_ms)
	rm -rf "$lab/trunk.git" "$lab/baseline" "$lab/tmp/export" "$lab/tmp/export.index"
	mkdir -p "$lab/tmp/export"
	if test "$tarball" = 0; then
		lab_say "exporting source of $LAB_UPSTREAM_COMMIT"
		lab_git -C "$lab/inputs/git" archive --format=tar "$LAB_UPSTREAM_COMMIT" |
			tar -xf - -C "$lab/tmp/export"
	else
		lab_say "fetching $LAB_TARBALL_URL"
		curl -fsSL -o "$lab/tmp/source.tar.gz" "$LAB_TARBALL_URL"
		got=$(shasum -a 256 "$lab/tmp/source.tar.gz" | awk '{ print $1 }')
		test "$got" = "$LAB_TARBALL_SHA256" ||
			lab_die "source archive sha256 is $got, expected $LAB_TARBALL_SHA256"
		tar -xzf "$lab/tmp/source.tar.gz" -C "$lab/tmp/export" --strip-components 1
		rm -f "$lab/tmp/source.tar.gz"
	fi
	lab_git init --quiet --bare --initial-branch=trunk "$lab/trunk.git"
	tree=$(
		cd "$lab/tmp/export" &&
			export GIT_DIR="$lab/trunk.git" GIT_WORK_TREE="$lab/tmp/export" GIT_INDEX_FILE="$lab/tmp/export.index" &&
			lab_git -c core.autocrlf=false -c core.filemode=true add -A &&
			lab_git write-tree
	)
	test "$tree" = "$LAB_SOURCE_TREE" ||
		lab_die "exported source tree is $tree, expected $LAB_SOURCE_TREE"
	commit=$(
		GIT_AUTHOR_NAME=$LAB_COMMIT_NAME GIT_AUTHOR_EMAIL=$LAB_COMMIT_EMAIL GIT_AUTHOR_DATE=$LAB_COMMIT_DATE \
			GIT_COMMITTER_NAME=$LAB_COMMIT_NAME GIT_COMMITTER_EMAIL=$LAB_COMMIT_EMAIL GIT_COMMITTER_DATE=$LAB_COMMIT_DATE \
			lab_git --git-dir="$lab/trunk.git" commit-tree -m "$LAB_COMMIT_MESSAGE" "$tree"
	)
	test "$commit" = "$LAB_BASELINE_COMMIT" ||
		lab_die "baseline commit is $commit, expected $LAB_BASELINE_COMMIT"
	lab_git --git-dir="$lab/trunk.git" update-ref refs/heads/trunk "$commit"
	lab_git --git-dir="$lab/trunk.git" update-ref refs/tags/lab-baseline "$commit"
	echo "$commit" >"$lab/baseline.commit"
	rm -rf "$lab/tmp/export" "$lab/tmp/export.index"
	# The pristine tree: a worktree pinned to the baseline, built once, never
	# edited. It is the reference side of every comparison and the donor of
	# build outputs for new worktrees.
	lab_git --git-dir="$lab/trunk.git" -c advice.detachedHead=false worktree add --quiet --detach "$lab/baseline" lab-baseline
	record_ms trunk $(($(lab_now_ms) - t0))
	mark_stage trunk
	lab_say "trunk.git created, baseline commit $commit"
fi
stop_after trunk

# --- 3. the one full build ---------------------------------------------------
if ! done_stage build; then
	{
		# -O3 -g and NO_TCLTK mirror the task's build command. The rest keeps
		# the build self-contained on macOS; none of it touches xdiff.
		echo "CFLAGS=-O3 -g"
		echo "NO_TCLTK=YesPlease"
		echo "NO_GETTEXT=YesPlease"
		echo "NO_CURL=YesPlease"
		echo "NO_EXPAT=YesPlease"
		echo "NO_OPENSSL=YesPlease"
		echo "NO_PYTHON=YesPlease"
		echo "NO_HOMEBREW=YesPlease"
		# The task builds Git's small Rust core (varint, hashing, loose object
		# helpers; nothing xdiff calls). The lab builds the C versions instead:
		# cargo refuses to build a crate that sits inside another Cargo
		# workspace, which is the case for the default lab location, and
		# cargo keys its cache on absolute paths, which defeats reuse of build
		# outputs across worktrees.
		echo "NO_RUST=YesPlease"
		# Fixed, so binaries do not depend on the home directory of the builder.
		echo "prefix=/var/empty/dibs-lab"
		if test "$(uname -s)" = Darwin; then
			# Git on macOS links CoreServices for its file system monitor
			# daemon. Loading that framework costs every Git process a few
			# milliseconds at start, which would swamp the merge-file unit
			# (one process per triple) and slow the test scripts. The workload
			# never uses the daemon, so build without it. Replacing
			# BASIC_LDFLAGS drops the framework and keeps the one other flag
			# the Makefile sets there, under the same linker version test.
			echo "FSMONITOR_DAEMON_BACKEND="
			echo "FSMONITOR_OS_SETTINGS="
			ld_major=$(ld -v 2>&1 | sed -n 's/.*PROJECT:[^ ]*-\([0-9][0-9]*\).*/\1/p')
			if test -n "$ld_major" && test "$ld_major" -ge 907; then
				echo "BASIC_LDFLAGS=-Wl,-no_warn_duplicate_libraries"
			else
				echo "BASIC_LDFLAGS="
			fi
		fi
	} >"$lab/make.args"
	lab_say "building Git in $lab/baseline with make -j$LAB_JOBS (log: $lab/logs/setup-build.log)"
	t0=$(lab_now_ms)
	lab_make "$lab" "$lab/baseline" >"$lab/logs/setup-build.log" 2>&1 ||
		lab_die "build failed; see $lab/logs/setup-build.log"
	record_ms build $(($(lab_now_ms) - t0))
	"$lab/baseline/git" version >/dev/null || lab_die "built git does not run"
	test -z "$(lab_git -C "$lab/baseline" status --porcelain)" ||
		lab_die "build left files that the source .gitignore does not cover"
	mark_stage build
	lab_say "full build took $(stage_ms build) ms"
fi
stop_after build

# --- 4. workload inputs -------------------------------------------------------
if ! done_stage inputs; then
	t0=$(lab_now_ms)
	python3 "$LAB_SCRIPTS/workload/run.py" prepare --lab "$lab"
	record_ms inputs $(($(lab_now_ms) - t0))
	mark_stage inputs
fi
stop_after inputs

# --- 5. golden outputs --------------------------------------------------------
if ! done_stage golden; then
	t0=$(lab_now_ms)
	lab_say "recording golden outputs (two passes, which must agree)"
	python3 "$LAB_SCRIPTS/workload/run.py" run --lab "$lab" --git "$lab/baseline/git" --out "$lab/tmp/golden-1.json"
	python3 "$LAB_SCRIPTS/workload/run.py" run --lab "$lab" --git "$lab/baseline/git" --out "$lab/tmp/golden-2.json"
	python3 "$LAB_SCRIPTS/workload/run.py" compare --golden "$lab/tmp/golden-1.json" --observed "$lab/tmp/golden-2.json" ||
		lab_die "baseline outputs differ between two passes; the workload is not deterministic"
	mv "$lab/tmp/golden-1.json" "$lab/golden.json"
	rm -f "$lab/tmp/golden-2.json"
	record_ms golden $(($(lab_now_ms) - t0))
	mark_stage golden
fi
stop_after golden

# --- 6. pristine outcomes of the selected upstream tests ---------------------
if ! done_stage tests; then
	t0=$(lab_now_ms)
	lab_say "recording pristine upstream test outcomes"
	python3 "$LAB_SCRIPTS/upstream-tests.py" run --tree "$lab/baseline" --scratch "$lab/tmp/tests-setup" \
		--jobs "$LAB_JOBS" --skip "$LAB_SKIP_TESTS" --out "$lab/tests-pristine.json" $LAB_TESTS
	record_ms tests $(($(lab_now_ms) - t0))
	mark_stage tests
fi
stop_after tests

# --- 7. lab description --------------------------------------------------------
python3 - "$lab" "$LAB_SCRIPTS" "$(stage_ms build)" "$(stage_ms golden)" "$(stage_ms tests)" \
	"$(($(lab_now_ms) - setup_start))" "$LAB_UPSTREAM_COMMIT" "$LAB_SOURCE_TREE" <<'EOF'
import json, os, platform, subprocess, sys, time
lab, scripts, build_ms, golden_ms, tests_ms, total_ms, upstream, tree = sys.argv[1:9]
def out(*argv):
    return subprocess.run(argv, capture_output=True, text=True).stdout.strip()
golden = json.load(open(os.path.join(lab, "golden.json")))
tests = json.load(open(os.path.join(lab, "tests-pristine.json")))
description = {
    "format": "dibs-lab-v1",
    "note": "Local lab that mirrors the OptimizationBench task git-history-change-summary. Not the official judge.",
    "created": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "upstream_commit": upstream,
    "source_tree": tree,
    "baseline_commit": open(os.path.join(lab, "baseline.commit")).read().strip(),
    "trunk_repository": "trunk.git",
    "trunk_branch": "trunk",
    "baseline_worktree": "baseline",
    "make_args": [line for line in open(os.path.join(lab, "make.args")).read().splitlines() if line],
    "platform": {"system": platform.system(), "release": platform.release(), "machine": platform.machine(),
                 "cpus": os.cpu_count(), "cc": out("cc", "--version").splitlines()[0] if out("cc", "--version") else ""},
    "workload": {"manifest_sha256": golden["manifest_sha256"],
                 "baseline_wall_ms": {unit["id"]: unit["wall_ms"] for unit in golden["units"]}},
    "tests": {script: result["summary"] for script, result in tests["scripts"].items()},
    "timings_ms": {"full_build": int(build_ms), "golden_two_passes": int(golden_ms),
                   "upstream_tests": int(tests_ms), "this_invocation": int(total_ms)},
}
with open(os.path.join(lab, "lab.json"), "w") as stream:
    json.dump(description, stream, indent=2)
    stream.write("\n")
EOF

du_mb=$(du -sm "$lab" | awk '{ print $1 }')
lab_say "ready: $lab (${du_mb} MB on disk)"
lab_say "full build $(stage_ms build) ms, golden outputs $(stage_ms golden) ms, upstream tests $(stage_ms tests) ms"
lab_say "next: $LAB_SCRIPTS/new-worktree.sh <name>"
