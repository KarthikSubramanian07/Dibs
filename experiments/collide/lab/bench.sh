#!/usr/bin/env bash
# Time the workload for a tree against the baseline build.
#
# usage: bench.sh [--runs N] [--no-aa] [--units a,b] [--out FILE] <worktree>
#
#   --runs N    number of measured pairs (default 7). One more pair runs
#               first as a warmup and is not counted.
#   --no-aa     skip the second baseline arm. Faster, and no noise floor.
#   --units     comma separated unit ids (default: all seven)
#   --out FILE  also keep the raw measurements in FILE
#
# Runs are interleaved unit by unit: in each repetition a unit runs once on
# the baseline, once on the candidate and once more on the baseline, back to
# back, and the arm that goes first rotates between repetitions. The second
# baseline arm gives a baseline against baseline (A/A) comparison from the
# same session, which is the noise floor of the measurement.
#
# Passing the baseline tree itself (<lab>/baseline) measures only the A/A.
#
# Every timed process is checked against the golden outputs, so a number is
# only ever reported for a tree that produces the right bytes. Tables go to
# stderr. The last line on stdout is one JSON object.
#
# This is a local lab on macOS. It is not the official benchmark judge, and
# its numbers are not benchmark scores.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

runs=7
aa=1
units=
out=
tree=
while test $# -gt 0; do
	case "$1" in
	--runs) runs=$2; shift 2 ;;
	--no-aa) aa=0; shift ;;
	--units) units=$2; shift 2 ;;
	--out) out=$2; shift 2 ;;
	-h | --help) sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
	-*) lab_die "unknown option $1" ;;
	*) tree=$1; shift ;;
	esac
done
test -n "$tree" && test -d "$tree" || lab_die "usage: bench.sh [--runs N] [--no-aa] [--units a,b] [--out FILE] <worktree>"
case "$runs" in
'' | *[!0-9]* | 0) lab_die "--runs needs a positive number" ;;
esac
tree=$(cd "$tree" && pwd -P)
lab=$(lab_dir_of "$tree")
baseline=$(cat "$lab/baseline.commit")

arms=(--arm "base=$lab/baseline/git")
if test "$tree" = "$lab/baseline"; then
	arms+=(--arm "base2=$lab/baseline/git")
else
	# Bring the candidate build up to date with its sources first.
	if ! lab_is_built "$tree"; then
		python3 "$LAB_SCRIPTS/hydrate.py" --donor "$lab/baseline" --tree "$tree" --baseline "$baseline"
	fi
	log="$lab/logs/bench-build-$(basename "$tree").log"
	lab_make "$lab" "$tree" >"$log" 2>&1 || lab_die "build failed; see $log"
	arms+=(--arm "cand=$tree/git")
	test "$aa" = 0 || arms+=(--arm "base2=$lab/baseline/git")
fi

measurements=${out:-"$lab/logs/bench-$(basename "$tree")-$(date +%Y%m%dT%H%M%S).json"}
extra=()
test -z "$units" || extra=(--units "$units")
lab_say "timing ${runs} pairs plus one warmup; arms: ${arms[*]}"
python3 "$LAB_SCRIPTS/workload/run.py" bench --lab "$lab" "${arms[@]}" --pairs "$runs" --warmups 1 \
	--out "$measurements" ${extra[@]+"${extra[@]}"} ||
	lab_die "measurement stopped: outputs differ from the golden outputs or the workload failed"
lab_say "raw measurements in $measurements"
python3 "$LAB_SCRIPTS/stats.py" "$measurements"
