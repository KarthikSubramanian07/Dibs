#!/usr/bin/env bash
# The correctness gate of the lab. Use it as the landing check.
#
# usage: check.sh [--quick] [--keep-logs] <worktree>
#
# Runs four steps in order and stops at the first failure:
#
#   1. scope   Against the lab baseline commit, only the 15 editable xdiff
#              files may differ. Nothing may be added or removed.
#   2. build   Incremental make. A tree without build outputs first gets
#              those of the baseline, so only what changed is compiled.
#   3. golden  The whole workload runs on the freshly built git. Stdout,
#              stderr and exit status of every process must match what the
#              baseline produced at setup.
#   4. tests   The upstream test scripts the task selects. Every test must
#              end as it does on the pristine source. Skipped with --quick.
#
# A failure prints one line with the reason on stderr. The last line on
# stdout is always one JSON object:
#   {"ok":true|false,"reason":...,"build_ms":...,"golden_ms":...,"tests_ms":...}
# Exit status is 0 when the tree passes, 1 when it fails, 2 on a usage error.
#
# This is a local lab on macOS. It is not the official benchmark judge.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

quick=0
keep=0
tree=
while test $# -gt 0; do
	case "$1" in
	--quick) quick=1; shift ;;
	--keep-logs) keep=1; shift ;;
	-h | --help) sed -n '2,23p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
	-*) echo "check: unknown option $1" >&2; exit 2 ;;
	*) tree=$1; shift ;;
	esac
done
if test -z "$tree" || ! test -d "$tree"; then
	echo "usage: check.sh [--quick] [--keep-logs] <worktree>" >&2
	exit 2
fi
tree=$(cd "$tree" && pwd -P)
lab=$(lab_dir_of "$tree") || exit 2
baseline=$(cat "$lab/baseline.commit")

logs="$lab/logs/check-$(basename "$tree")-$(date +%Y%m%dT%H%M%S)-$$"
mkdir -p "$logs"
start=$(lab_now_ms)
scope_ms=null build_ms=null golden_ms=null tests_ms=null hydrated=false

finish() { # finish <ok> <step> <reason>
	local ok=$1 step=$2 reason=$3 code=0
	if test "$ok" = true; then
		echo "check: ok ($tree)" >&2
		test "$keep" = 1 || rm -rf "$logs"
	else
		echo "check: FAIL at $step: $reason" >&2
		echo "check: logs kept in $logs" >&2
		code=1
	fi
	rm -rf "$lab/tmp/tests-check-$$"
	OK=$ok STEP=$step REASON=$reason QUICK=$quick HYDRATED=$hydrated \
		SCOPE_MS=$scope_ms BUILD_MS=$build_ms GOLDEN_MS=$golden_ms TESTS_MS=$tests_ms \
		TOTAL_MS=$(($(lab_now_ms) - start)) TREE=$tree LOGS=$logs KEPT=$( (test "$ok" = false || test "$keep" = 1) && echo 1 || echo 0) \
		python3 -c '
import json, os
e = os.environ
number = lambda key: None if e[key] == "null" else int(e[key])
ok = e["OK"] == "true"
print(json.dumps({
    "ok": ok,
    "reason": None if ok else e["STEP"] + ": " + e["REASON"],
    "failed_step": None if ok else e["STEP"],
    "build_ms": number("BUILD_MS"), "golden_ms": number("GOLDEN_MS"), "tests_ms": number("TESTS_MS"),
    "scope_ms": number("SCOPE_MS"), "total_ms": number("TOTAL_MS"),
    "quick": e["QUICK"] == "1", "hydrated": e["HYDRATED"] == "true",
    "tree": e["TREE"], "logs": e["LOGS"] if e["KEPT"] == "1" else None,
    "judge": "local lab, not the official benchmark judge",
}))'
	exit $code
}

# --- 1. scope -----------------------------------------------------------------
t0=$(lab_now_ms)
lab_git -C "$tree" cat-file -e "$baseline^{commit}" 2>/dev/null ||
	finish false scope "the lab baseline commit $baseline is not in this repository"
status=$(lab_git -C "$tree" diff --name-status --no-renames "$baseline" -- 2>"$logs/scope.err") ||
	finish false scope "git diff against the baseline failed: $(head -1 "$logs/scope.err")"
# First reason why a list of changes ("<status><TAB><path>" lines) is out of scope.
scope_reason() {
	local kind path allowed
	while IFS=$'\t' read -r kind path; do
		test -n "$kind" || continue
		allowed=0
		case " $LAB_EDITABLE " in
		*" $path "*) allowed=1 ;;
		esac
		case "$kind" in
		A) echo "$path was added; files may not be added"; return ;;
		D) echo "$path was removed; files may not be removed"; return ;;
		M) test "$allowed" = 1 || { echo "$path was changed; only the 15 editable xdiff files may differ"; return; } ;;
		*) echo "$path has change type $kind; only content edits of the 15 editable xdiff files are allowed"; return ;;
		esac
	done
}
reason=$(printf '%s\n' "$status" | scope_reason)
test -z "$reason" || finish false scope "$reason"
untracked=$(lab_git -C "$tree" ls-files --others --exclude-standard | head -1)
test -z "$untracked" || finish false scope "$untracked is untracked; files may not be added"
bytes=0
for path in $LAB_EDITABLE; do
	test -f "$tree/$path" || finish false scope "$path is missing"
	bytes=$((bytes + $(wc -c <"$tree/$path")))
done
test "$bytes" -le "$LAB_EDITABLE_MAX_BYTES" ||
	finish false scope "editable files total $bytes bytes; the limit is $LAB_EDITABLE_MAX_BYTES"
scope_ms=$(($(lab_now_ms) - t0))

# --- 2. build -----------------------------------------------------------------
t0=$(lab_now_ms)
if ! lab_is_built "$tree"; then
	hydrated=true
	python3 "$LAB_SCRIPTS/hydrate.py" --donor "$lab/baseline" --tree "$tree" --baseline "$baseline" 2>"$logs/hydrate.log" ||
		finish false build "could not reuse baseline build outputs: $(tail -1 "$logs/hydrate.log")"
fi
if ! lab_make "$lab" "$tree" >"$logs/build.log" 2>&1; then
	build_ms=$(($(lab_now_ms) - t0))
	first=$(grep -m1 -E 'error:|Error [0-9]+|\*\*\*' "$logs/build.log" | cut -c1-300)
	finish false build "make failed: ${first:-see build.log}"
fi
test -x "$tree/git" || finish false build "make succeeded and left no git binary"
build_ms=$(($(lab_now_ms) - t0))
echo "check: build ok, $(grep -c '^ *CC ' "$logs/build.log") files compiled, ${build_ms} ms" >&2

# --- 3. golden outputs ----------------------------------------------------------
t0=$(lab_now_ms)
reason=$(python3 "$LAB_SCRIPTS/workload/run.py" run --lab "$lab" --git "$tree/git" --golden "$lab/golden.json" \
	--out "$logs/outputs.json" 2>"$logs/workload.log")
ran=$?
golden_ms=$(($(lab_now_ms) - t0))
case "$ran" in
0) ;;
1) finish false golden "${reason:-outputs differ from the baseline}" ;;
*) finish false golden "the workload could not run: $(tail -1 "$logs/workload.log")" ;;
esac
echo "check: golden outputs match, ${golden_ms} ms" >&2

# --- 4. upstream tests ----------------------------------------------------------
if test "$quick" = 0; then
	t0=$(lab_now_ms)
	if ! python3 "$LAB_SCRIPTS/upstream-tests.py" run --tree "$tree" --scratch "$lab/tmp/tests-check-$$" \
		--jobs "$LAB_JOBS" --skip "$LAB_SKIP_TESTS" --out "$logs/tests.json" $LAB_TESTS 2>"$logs/tests.log"; then
		tests_ms=$(($(lab_now_ms) - t0))
		finish false tests "the test scripts could not run: $(tail -1 "$logs/tests.log")"
	fi
	cp "$lab/tmp/tests-check-$$"/*.log "$logs/" 2>/dev/null
	reason=$(python3 "$LAB_SCRIPTS/upstream-tests.py" compare --pristine "$lab/tests-pristine.json" --observed "$logs/tests.json")
	compared=$?
	tests_ms=$(($(lab_now_ms) - t0))
	test "$compared" = 0 || finish false tests "${reason:-comparison failed}"
	echo "check: upstream tests match the pristine outcomes, ${tests_ms} ms" >&2
fi

finish true "" ""
