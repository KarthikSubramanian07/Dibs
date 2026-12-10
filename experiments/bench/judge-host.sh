#!/usr/bin/env bash
# Run the OptimizationBench judge for one candidate on this Docker host.
#
# This script changes nothing in the benchmark. It clones the pinned release,
# pulls the pinned task image by digest, overlays a candidate onto a pristine
# source tree taken from that image, exports it with the benchmark's own
# exporter and calls the benchmark's own judge. The host it runs on is recorded
# next to the result, because a result only means something together with its
# host. See README.md in this directory.
#
# Usage:
#   judge-host.sh <candidate> <mode> <work-dir> <out-dir>
#
#   candidate  "baseline" for the untouched tree, or a directory that holds
#              xdiff/ with the 15 editable files
#   mode       provisional | provisional-score-through | gates-only | image-check
#   work-dir   scratch space (clone, caches, pristine tree); needs about 25 GB
#   out-dir    fresh directory that receives everything worth keeping
set -uo pipefail

CANDIDATE=${1:?candidate}
MODE=${2:?mode}
WORK=${3:?work dir}
OUT=${4:?out dir}

TASK=git-history-change-summary
BENCH_URL=https://github.com/replit/optimization-bench.git
BENCH_TAG=optimbench-v1.0.0
BENCH_COMMIT=c119e10b36b824a244ee01aa879b99ebfccf5bc8
IMAGE_REPO=public.ecr.aws/h1f5v5u6/optimbench
IMAGE_DIGEST=sha256:7b994964fc10dee23188848bf92e7cf46dd9bdb1b26b4092319c99a5ea43d25a
TASK_IMAGE="$IMAGE_REPO@$IMAGE_DIGEST"
HERE=$(cd "$(dirname "$0")" && pwd)

case "$MODE" in
  provisional|provisional-score-through|gates-only|image-check) ;;
  *) echo "unknown mode: $MODE" >&2; exit 64 ;;
esac

# The benchmark's scoring commands run the judge as root ("sudo taskset -c 0-7
# /opt/judge/bin/python"). Its containers run as uid 10000 and leave files in
# the judge's scratch directories that only root can remove afterwards.
if [ "$(id -u)" != 0 ]; then
  mkdir -p "$OUT"
  sudo --preserve-env=ImageOS,ImageVersion bash "$0" "$@"
  rc=$?
  sudo chown -R "$(id -u):$(id -g)" "$OUT"
  exit $rc
fi

mkdir -p "$WORK" "$OUT"
WORK=$(cd "$WORK" && pwd)
OUT=$(cd "$OUT" && pwd)
STAGES="$OUT/stages.tsv"
: > "$STAGES"

stage() { # stage <name> <command...>; records exit status and seconds
  local name=$1; shift
  local start rc
  start=$(date +%s)
  echo "::group::$name"
  "$@"
  rc=$?
  echo "::endgroup::"
  printf '%s\t%s\t%s\n' "$name" "$rc" "$(( $(date +%s) - start ))" >> "$STAGES"
  return $rc
}

fail() { # fail <stage that blocked the run>
  echo "$1" > "$OUT/blocked-at.txt"
  echo "BLOCKED at stage: $1" >&2
  python3 "$HERE/host_facts.py" > "$OUT/host-facts.json" 2>/dev/null || true
  write_run_facts 70
  exit 70
}

write_run_facts() {
  python3 - "$OUT" "$1" <<EOF
import json, sys, pathlib
out, rc = pathlib.Path(sys.argv[1]), int(sys.argv[2])
stages = [dict(zip(("stage", "exit_code", "seconds"), line.split("\t")))
          for line in (out / "stages.tsv").read_text().splitlines() if line]
for row in stages:
    row["exit_code"], row["seconds"] = int(row["exit_code"]), int(row["seconds"])
blocked = out / "blocked-at.txt"
json.dump({
    "task": "$TASK", "candidate": "$CANDIDATE_NAME", "mode": "$MODE",
    "benchmark": {"repository": "$BENCH_URL", "tag": "$BENCH_TAG", "commit": "$BENCH_COMMIT"},
    "task_image": "$TASK_IMAGE",
    "judge_exit_code": rc if not blocked.exists() else None,
    "blocked_at": blocked.read_text().strip() if blocked.exists() else None,
    "stages": stages,
}, open(out / "run-facts.json", "w"), indent=2)
EOF
}

if [ "$CANDIDATE" = baseline ]; then
  CANDIDATE_NAME=baseline
else
  CANDIDATE_NAME=$(basename "$(cd "$CANDIDATE" && pwd)")
fi

python3 "$HERE/host_facts.py" > "$OUT/host-facts.json"
cat "$OUT/host-facts.json"

# 1. The pinned benchmark release, without the multi-gigabyte LFS corpus.
clone_bench() {
  rm -rf "$WORK/optimization-bench"
  GIT_LFS_SKIP_SMUDGE=1 git clone --quiet --depth 1 --branch "$BENCH_TAG" \
    "$BENCH_URL" "$WORK/optimization-bench" || return 1
  cd "$WORK/optimization-bench" || return 1
  [ "$(git rev-parse HEAD)" = "$BENCH_COMMIT" ] || { echo "tag moved: $(git rev-parse HEAD)"; return 1; }
  git lfs install --local --skip-smudge || return 1
  if [ "$MODE" != image-check ]; then
    # Only this task's verifier bodies: about 123 MB of expected outputs and cases.
    git lfs pull --include "tasks/$TASK/**" --exclude "" || return 1
    git lfs ls-files --size --include "tasks/$TASK/**" | tee "$OUT/lfs-objects.txt"
  fi
  git status --short | head -20
}
stage clone-benchmark clone_bench || fail clone-benchmark
BENCH="$WORK/optimization-bench"

# 2. The task image, by digest, exactly as pinned in the task's task.toml.
pull_image() {
  grep -q "$IMAGE_DIGEST" "$BENCH/tasks/$TASK/task.toml" || { echo "digest is not the one pinned in task.toml"; return 1; }
  docker pull --quiet "$TASK_IMAGE" || return 1
  docker image inspect --format '{{.Id}} {{.Size}}' "$TASK_IMAGE" | tee "$OUT/image-id.txt"
}
stage pull-image pull_image || fail pull-image

# 3. A trusted pristine tree from a fresh container, never from a candidate.
take_pristine() {
  rm -rf "$WORK/pristine"
  local cid
  cid=$(docker create "$TASK_IMAGE") || return 1
  docker cp "$cid:/app/git" "$WORK/pristine"; local rc=$?
  docker rm "$cid" > /dev/null
  return $rc
}
stage take-pristine take_pristine || fail take-pristine

# 4. The candidate tree: pristine plus the candidate's xdiff files.
overlay() {
  rm -rf "$WORK/candidate-source" "$WORK/candidate-xdiff"
  cp -a "$WORK/pristine" "$WORK/candidate-source" || return 1
  # The editable files, as the task's own release.json declares them. The
  # image's tree also holds build objects next to them; those are not source.
  local allowed file want have
  mapfile -t allowed < <(python3 -c 'import json, sys
print("\n".join(json.load(open(sys.argv[1]))["source_policy"]["allowed_files"]))' \
    "$BENCH/tasks/$TASK/release.json")
  [ "${#allowed[@]}" -eq 15 ] || { echo "expected 15 editable files, found ${#allowed[@]}"; return 1; }
  if [ "$CANDIDATE" != baseline ]; then
    want=$(printf '%s\n' "${allowed[@]}" | sort)
    have=$(cd "$CANDIDATE" && find xdiff -type f | sort) || return 1
    [ "$want" = "$have" ] || { echo "candidate xdiff/ must hold exactly the 15 editable files"; diff <(echo "$want") <(echo "$have"); return 1; }
    for file in "${allowed[@]}"; do
      cp "$CANDIDATE/$file" "$WORK/candidate-source/$file" || return 1
    done
  fi
  mkdir "$WORK/candidate-xdiff"
  for file in "${allowed[@]}"; do
    cp "$WORK/candidate-source/$file" "$WORK/candidate-xdiff/" || return 1
    diff -u "$WORK/pristine/$file" "$WORK/candidate-source/$file"
  done > "$OUT/candidate.diff"
  echo "candidate diff against pristine: $(grep -c '^[-+][^-+]' "$OUT/candidate.diff") changed lines"
  cat "$OUT/candidate.diff"
  (cd "$WORK/candidate-xdiff" && sha256sum -- *) > "$OUT/candidate-xdiff.sha256"
}
stage overlay-candidate overlay || fail overlay-candidate

if [ "$MODE" = image-check ]; then
  # Not the judge. This is the task's own public check, the commands the task's
  # instruction.md gives an agent, run inside the pinned image without network.
  image_check() {
    docker run --rm --network none \
      -v "$WORK/candidate-xdiff:/candidate-xdiff:ro" "$TASK_IMAGE" sh -ec '
        cp /candidate-xdiff/*.c /candidate-xdiff/*.h /app/git/xdiff/
        sh /app/workload/build.sh /app/build
        /app/build/run > /tmp/public.json
        python3 /app/workload/check_public.py /tmp/public.json
        echo "PUBLIC CHECK PASSED"
        export GIT_TEST_INSTALLED=/app/build/project GIT_EXEC_PATH=/app/build/project
        make -C /app/build/project CFLAGS="-O3 -g" NO_TCLTK=YesPlease GIT-BUILD-OPTIONS
        GIT_SKIP_TESTS=t4015.129 make -C /app/build/project/t GIT_TEST_OPTS=--tee "T=t4000-diff-format.sh t4002-diff-basic.sh t4033-diff-patience.sh t4048-diff-combined-binary.sh t4050-diff-histogram.sh t4015-diff-whitespace.sh t4055-diff-context.sh t6403-merge-file.sh t6427-diff3-conflict-markers.sh" test || echo "UPSTREAM SUITES EXIT $? (the pristine tree has two known failing t6403 identities in a hardened container; compare with a baseline run)"
      ' 2>&1 | tee "$OUT/image-check.log" | grep -vE '^\s+(CC|LINK|AR|GEN|BUILTIN|SUBDIR|CP|MKDIR|LN/CP|MSGFMT|INSTALL|\* new)'
    return "${PIPESTATUS[0]}"
  }
  stage image-check image_check
  rc=$?
  write_run_facts "$rc"
  exit 0
fi

# 5. The judge's own locked host dependencies, in a dedicated environment.
host_tools() {
  python3 -m venv "$WORK/venv" || return 1
  "$WORK/venv/bin/pip" install --quiet --require-hashes --only-binary=:all: \
    -r "$BENCH/judge/requirements-interface.lock" \
    -r "$BENCH/judge/requirements-host-registry.lock" || return 1
  "$WORK/venv/bin/python" --version
}
stage host-tools host_tools || fail host-tools
PY="$WORK/venv/bin/python"
cd "$BENCH" || fail enter-checkout
export PYTHONPATH=.:tools

# The benchmark's read-only host preflight. Informational here: it does not
# decide anything, and it is expected to complain about a non-reference host.
preflight() { "$PY" -m tools.scoring_host check --task "$TASK" 2>&1 | tee "$OUT/scoring-host-check.txt"; return 0; }
stage scoring-host-check preflight

# 6. Export only the declared editable roots, with the benchmark's exporter.
export_candidate() {
  rm -rf "$WORK/export"
  "$PY" -m tools.export_candidate_source --task "$TASK" \
    --source "$WORK/candidate-source" --pristine "$WORK/pristine" \
    --out "$WORK/export" || return 1
  cp "$WORK/export/submission.json" "$OUT/submission.json"
}
stage export-candidate export_candidate || fail export-candidate

# 7. The judge. Flags follow the benchmark's README ("Scoring", step 4) and
# docs/agent-runner.md. No sampling, warmup, precision or threshold is changed.
JUDGE_ARGS=(--task "$TASK" --artifacts "$WORK/export/submission.json"
            --mode provisional --separate-sandbox
            --image "$TASK_IMAGE" --cache "$WORK/score-cache" --out "$WORK/result")
case "$MODE" in
  provisional) JUDGE_ARGS+=(--stop-on-gate) ;;
  provisional-score-through) ;;
  gates-only) JUDGE_ARGS+=(--gates-only --stop-on-gate) ;;
esac
# The README pins the judge to CPUs 0-7. On a host with fewer CPUs that is not
# possible, so the judge runs unpinned and is left to refuse on its own terms.
if [ "$(nproc --all)" -ge 8 ]; then
  JUDGE_ARGS+=(--cpuset 0-7)
  RUNNER=(taskset -c 0-7 "$PY")
else
  RUNNER=("$PY")
fi
rm -rf "$WORK/result"
printf '%s ' "${RUNNER[@]}" -m judge.score "${JUDGE_ARGS[@]}" | tee "$OUT/judge-command.txt"; echo

run_judge() {
  "${RUNNER[@]}" -m judge.score "${JUDGE_ARGS[@]}" 2>&1 | tee "$OUT/judge-stdout.txt"
  return "${PIPESTATUS[0]}"
}
stage judge run_judge
JUDGE_RC=$?
echo "judge exit code: $JUDGE_RC"

# 8. Keep the whole result directory, minus rebuildable build trees and
# anything large. Held-out bodies are never copied into an artifact.
keep() {
  mkdir -p "$OUT/result"
  [ -d "$WORK/result" ] || return 0
  (cd "$WORK/result" && find . -type f -size -8M \
      ! -path './candidate/build/*' ! -path './candidate/source/*' -print0 \
    | tar --null -T - -cf - 2>/dev/null) | tar -C "$OUT/result" -xf -
  (cd "$WORK/result" && find . -type f -printf '%s\t%p\n' | sort -k2) > "$OUT/result-manifest.tsv"
  du -sh "$WORK/result" "$OUT/result" 2>/dev/null
}
stage keep-result keep
python3 "$HERE/host_facts.py" > "$OUT/host-facts-after.json"
df -h "$WORK" | tail -1 > "$OUT/disk-after.txt"
write_run_facts "$JUDGE_RC"
exit 0
