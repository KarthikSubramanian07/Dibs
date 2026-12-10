#!/usr/bin/env bash
# Replays the merge history of one public repository: clone, count, extract,
# replay through the merge engines, collision curves, provenance.
#
# The fleet workflow (.github/workflows/replay-fleet.yml) runs this once per
# repository on a GitHub runner. It runs the same way on a laptop:
#
#   CORPUS_BIN=corpus/bin/corpus REPLAY_BIN=target/release/dibs-replay \
#     experiments/replay/fleet/run-repo.sh redis/redis /tmp/fleet
#
# Arguments: <owner/name[@rev]> <work dir>
# Everything is written under <work dir>; the files worth keeping are in
# <work dir>/result/ (small JSON, no corpus).
#
# Settings, from the environment:
#   MODE            full (default) or count: count clones without trees and
#                   only counts merges
#   MIN_MERGES      drop the repository below this many two-parent merges (500)
#   MAX_MERGES      extract only the N oldest two-parent merges, 0 for all (0)
#   ENGINE_SAMPLE   merges with both-changed files that go through the
#                   engines, drawn with a fixed seed, 0 for all (2000)
#   ENGINES         engines to run (git,mergiraf,weave,dibs)
#   EXTRACT_SECS    time budget of the extraction (3000)
#   ENGINE_SECS     time budget of the engine replay (1200)
#   COLLIDE_SECS    time budget of the collision curves (900)
#   MIN_FREE_GB     stop the extraction when free disk falls below this (3)
#   WORKERS         worker processes for each stage (4)
#   STAGES          all (default), or engines: skip the collision curves
#   RUN_URL         stored in the provenance (the workflow run)
#   DIBS_DIR        checkout of this repository, for dibs-replay's provenance
#                   (the current directory)
#
# A stage that runs out of time or disk stops cleanly and the next stage uses
# what it finished. fleet.json says which stages were complete. An
# extraction that stopped early resumes when the same command runs again over
# the same work dir (the workflow keeps it in the Actions cache).

set -uo pipefail

spec=${1:?usage: run-repo.sh <owner/name[@rev]> <work dir>}
work=${2:?usage: run-repo.sh <owner/name[@rev]> <work dir>}

MODE=${MODE:-full}
MIN_MERGES=${MIN_MERGES:-500}
MAX_MERGES=${MAX_MERGES:-0}
ENGINE_SAMPLE=${ENGINE_SAMPLE:-2000}
ENGINES=${ENGINES:-git,mergiraf,weave,dibs}
EXTRACT_SECS=${EXTRACT_SECS:-3000}
ENGINE_SECS=${ENGINE_SECS:-1200}
COLLIDE_SECS=${COLLIDE_SECS:-900}
MIN_FREE_GB=${MIN_FREE_GB:-3}
WORKERS=${WORKERS:-4}
STAGES=${STAGES:-all}
RUN_URL=${RUN_URL:-local}
DIBS_DIR=${DIBS_DIR:-$PWD}
CORPUS_BIN=${CORPUS_BIN:-corpus}
REPLAY_BIN=${REPLAY_BIN:-dibs-replay}

repo=${spec%%@*}
rev=HEAD
[[ $spec == *@* ]] && rev=${spec#*@}
slug=${repo//\//__}
name=${repo#*/}

src=$work/src.git
cdir=$work/corpus
res=$work/result
mkdir -p "$work" "$res"
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
now() { date +%s; }

# Facts gathered along the way, one key=value per line (the last one wins),
# written into fleet.json at the end.
facts=$work/facts.txt
: > "$facts"
set_fact() { printf '%s=%s\n' "$1" "${2//$'\n'/ }" >> "$facts"; }
set_fact status started
set_fact extract not_run
set_fact engines not_run
set_fact collide not_run

write_fleet() {
  python3 - "$res/fleet.json" "$facts" <<PY
import json, sys
f = dict(l.rstrip("\n").split("=", 1) for l in open(sys.argv[2]) if "=" in l)
ints = {"merges_total", "merges_two_parent", "merges_extracted", "records_replayed_on",
        "clone_seconds", "extract_seconds", "engines_seconds", "collide_seconds",
        "free_gb_after_clone", "clone_mb", "commits", "corpus_mb"}
for k in list(f):
    if k in ints and f[k] != "":
        try: f[k] = int(float(f[k]))
        except ValueError: pass
doc = {
  "schema": "dibs-replay-fleet/v1",
  "repo": "$repo",
  "slug": "$slug",
  "rev_asked": "$rev",
  "run_url": "$RUN_URL",
  "mode": "$MODE",
  "settings": {"stages": "$STAGES", "min_merges": $MIN_MERGES, "max_merges": $MAX_MERGES,
               "engine_sample": $ENGINE_SAMPLE, "engines": "$ENGINES",
               "extract_secs": $EXTRACT_SECS, "engine_secs": $ENGINE_SECS,
               "collide_secs": $COLLIDE_SECS, "min_free_gb": $MIN_FREE_GB,
               "workers": $WORKERS},
  **f,
}
json.dump(doc, open(sys.argv[1], "w"), indent=1, sort_keys=True)
PY
}
trap 'write_fleet' EXIT

free_gb() { df -Pk "$work" | awk 'NR==2 {printf "%d", $4/1048576}'; }

set_fact git_version "$(git version)"
set_fact runner "$(uname -srm) $(nproc 2>/dev/null || sysctl -n hw.ncpu) cpus"

# 1. Clone. Merges need every blob, so a full clone; only the default
# branch, no tags. The count mode needs commits only (--filter=tree:0).
t0=$(now)
if [[ -d $src ]]; then
  log "clone exists: $src"
else
  log "cloning $repo ($MODE)"
  args=(--bare --single-branch --no-tags)
  [[ $MODE == count ]] && args+=(--filter=tree:0)
  if ! git clone "${args[@]}" "https://github.com/$repo" "$src" >&2; then
    set_fact status failed; set_fact reason "clone failed"; exit 1
  fi
fi
set_fact clone_seconds $(( $(now) - t0 ))
set_fact clone_mb "$(du -sm "$src" | cut -f1)"
set_fact free_gb_after_clone $(free_gb)

head=$(git --git-dir="$src" rev-parse --verify "$rev^{commit}") || {
  set_fact status failed; set_fact reason "revision $rev not found (an empty repository has none)"; exit 1; }
set_fact head $head
set_fact head_date "$(git --git-dir="$src" log -1 --format=%cI "$head")"
set_fact branch "$(git --git-dir="$src" symbolic-ref --short HEAD 2>/dev/null)"

# 2. Count.
merges_total=$(git --git-dir="$src" rev-list --merges --count "$head")
merges2=$(git --git-dir="$src" rev-list --merges --max-parents=2 --count "$head")
commits=$(git --git-dir="$src" rev-list --count "$head")
set_fact merges_total "$merges_total"
set_fact merges_two_parent "$merges2"
set_fact commits "$commits"
log "$repo at ${head:0:12}: $merges2 two-parent merges, $commits commits"
echo "$head" > "$res/head.txt"

if (( merges2 < MIN_MERGES )); then
  set_fact status dropped
  set_fact reason "$merges2 two-parent merges, fewer than $MIN_MERGES"
  log "dropped: $merges2 two-parent merges"
  exit 0
fi
if [[ $MODE == count ]]; then
  set_fact status counted; exit 0
fi

# 3. Extract, with a time budget and a disk watchdog. SIGINT makes the
# extractor finish the records in flight and keep merges.jsonl.partial,
# which the same command resumes.
xargs=(extract --repo "$src" --out "$cdir" --name "$name" --rev "$head" --workers "$WORKERS")
(( MAX_MERGES > 0 )) && xargs+=(--limit "$MAX_MERGES")
set_fact extract_command "corpus ${xargs[*]}"
t0=$(now)
log "extracting (budget ${EXTRACT_SECS}s)"
"$CORPUS_BIN" "${xargs[@]}" >&2 &
xpid=$!
stop_reason=
while kill -0 "$xpid" 2>/dev/null; do
  sleep 10
  if (( $(now) - t0 >= EXTRACT_SECS )); then stop_reason="time budget"; fi
  if (( $(free_gb) < MIN_FREE_GB )); then stop_reason="free disk below ${MIN_FREE_GB} GB"; fi
  if [[ -n $stop_reason ]]; then
    log "stopping the extraction: $stop_reason"
    kill -INT "$xpid" 2>/dev/null
    for _ in $(seq 120); do kill -0 "$xpid" 2>/dev/null || break; sleep 1; done
    kill -KILL "$xpid" 2>/dev/null
    break
  fi
done
wait "$xpid"; xstatus=$?
set_fact extract_seconds $(( $(now) - t0 ))
rm -rf "$cdir/work.git"

if [[ -f $cdir/merges.jsonl ]]; then
  set_fact extract complete
  corpus_file=$cdir/merges.jsonl
  cp "$cdir/summary.json" "$res/corpus-summary.json"
elif [[ -f $cdir/merges.jsonl.partial ]]; then
  set_fact extract "partial: ${stop_reason:-exit $xstatus}"
  # Only complete lines: a killed writer can leave half a record.
  corpus_file=$work/prefix/merges.jsonl
  mkdir -p "$work/prefix"
  python3 - "$cdir/merges.jsonl.partial" "$corpus_file" <<'PY'
import sys
with open(sys.argv[1], "rb") as src, open(sys.argv[2], "wb") as dst:
    for line in src:
        if line.endswith(b"\n"):
            dst.write(line)
PY
else
  set_fact extract "failed: exit $xstatus"
  set_fact status failed; set_fact reason "extraction produced no records"; exit 1
fi
extracted=$(wc -l < "$corpus_file" | tr -d ' ')
set_fact merges_extracted "$extracted"
set_fact corpus_mb "$(du -sm "$corpus_file" | cut -f1)"
log "extraction: $extracted records"
if (( extracted == 0 )); then
  set_fact status failed; set_fact reason "no records extracted"; exit 1
fi

# git's verdict over every extracted record. Reads only the "git" block of
# each line, so it stays fast on large corpora.
python3 - "$corpus_file" "$res/corpus-counts.json" <<'PY'
import json, sys
dec = json.JSONDecoder()
c = dict(records=0, git_clean=0, git_conflicted=0, git_failed=0, clean_hand_edited=0,
         with_both_changed=0, mainline=0, first_date=None, last_date=None)
with open(sys.argv[1], encoding="utf-8") as f:
    for line in f:
        c["records"] += 1
        i = line.index('"git":{') + 6
        g, _ = dec.raw_decode(line, i)
        if "error" in g:
            c["git_failed"] += 1
        elif g["clean"]:
            c["git_clean"] += 1
            c["clean_hand_edited"] += not g["matches_auto"]
        else:
            c["git_conflicted"] += 1
        c["with_both_changed"] += not line.rstrip().endswith('"both":[]}')
        c["mainline"] += '"mainline":true' in line[:line.index('"git":{')]
        d = line.index('"date":"') + 8
        date = line[d:line.index('"', d)]
        c["first_date"] = c["first_date"] or date
        c["last_date"] = date
json.dump(c, open(sys.argv[2], "w"), indent=1)
PY

cd "$DIBS_DIR" || exit 1

# 4. Engines on a seeded sample of merges with both-changed files.
t0=$(now)
log "engine replay (sample $ENGINE_SAMPLE, budget ${ENGINE_SECS}s)"
"$REPLAY_BIN" run --corpus "$corpus_file" --git-dir "$src" --name "$name" \
  --out "$res/engines.json" --checkpoint "$work/engines.ckpt.jsonl" \
  --no-collide --engines "$ENGINES" --sample "$ENGINE_SAMPLE" \
  --workers "$WORKERS" --stop-after-secs "$ENGINE_SECS" >&2 \
  && engines_state=done || engines_state="failed: exit $?"
set_fact engines "$engines_state"
set_fact engines_seconds $(( $(now) - t0 ))

# 5. Collision curves over every extracted merge.
if [[ $STAGES == engines ]]; then
  set_fact collide skipped
  set_fact status "$([[ $engines_state == done ]] && echo ok || echo incomplete)"
  log "engines: $engines_state, collisions: skipped (STAGES=engines)"
  exit 0
fi
t0=$(now)
log "collision curves (budget ${COLLIDE_SECS}s)"
"$REPLAY_BIN" run --corpus "$corpus_file" --git-dir "$src" --name "$name" \
  --out "$res/collide.json" --no-engines \
  --workers "$WORKERS" --stop-after-secs "$COLLIDE_SECS" >&2 \
  && collide_state=done || collide_state="failed: exit $?"
set_fact collide "$collide_state"
set_fact collide_seconds $(( $(now) - t0 ))

# 6. One report.
if [[ -f $res/engines.json && -f $res/collide.json ]]; then
  "$REPLAY_BIN" combine --out "$res/report.json" --engines "$res/engines.json" \
    --collide "$res/collide.json" >&2 && rm -f "$res/engines.json" "$res/collide.json"
fi

if [[ $engines_state == done && $collide_state == done ]]; then
  set_fact status ok
else
  set_fact status incomplete
fi
log "engines: $engines_state, collisions: $collide_state"
exit 0
