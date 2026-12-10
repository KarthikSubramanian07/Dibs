#!/usr/bin/env bash
# Download the artifact of one bench-judge run and write a compact record.
#
#   fetch-result.sh <run-id> [owner/repo]
#
# Writes results/bench/<run-id>.json at the repository root: the judge's score
# fields, the host facts, the run URL, the commit and the label that must stay
# with the numbers. Nothing is computed here; every value comes from the
# artifact or from the run's own metadata. Needs gh (authenticated) and python3.
set -euo pipefail

RUN=${1:?usage: fetch-result.sh <run-id> [owner/repo]}
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(git -C "$HERE" rev-parse --show-toplevel)
REPO=${2:-$(cd "$ROOT" && gh repo view --json nameWithOwner --jq .nameWithOwner)}
DEST="$ROOT/results/bench/$RUN.json"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

gh run download "$RUN" --repo "$REPO" --name "bench-judge-$RUN" --dir "$TMP/out"
gh run view "$RUN" --repo "$REPO" \
  --json url,headSha,headBranch,status,conclusion,createdAt,updatedAt,displayTitle > "$TMP/run.json"

python3 - "$TMP" "$RUN" <<'EOF' > "$TMP/args"
import json, pathlib, sys
tmp, run_id = pathlib.Path(sys.argv[1]), sys.argv[2]
run = json.loads((tmp / "run.json").read_text())
try:
    compact = json.loads((tmp / "out/compact.json").read_text())
except (OSError, ValueError):
    compact = {}
# The commit that held the candidate, as the run itself recorded it; the
# workflow's own commit only if the run stopped before recording one.
print(run["url"])
print(compact.get("commit") or run["headSha"])
print(compact.get("ref") or run["headBranch"])
EOF
{ read -r URL; read -r COMMIT; read -r REF; } < "$TMP/args"

python3 "$HERE/summarize.py" "$TMP/out" --json "$TMP/record.json" --markdown /dev/null \
  --run-url "$URL" --run-id "$RUN" --commit "$COMMIT" --ref "$REF"

mkdir -p "$(dirname "$DEST")"
python3 - "$TMP" "$DEST" <<'EOF'
import json, pathlib, sys
tmp, dest = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
record = json.loads((tmp / "record.json").read_text())
run = json.loads((tmp / "run.json").read_text())
record["workflow_run"] = {key: run.get(key) for key in
                          ("displayTitle", "status", "conclusion", "createdAt", "updatedAt", "headSha")}
dest.write_text(json.dumps(record, indent=2) + "\n")
score = record.get("score") or {}
print(dest)
print(f"candidate={record.get('candidate')} mode={record.get('mode')} host={record.get('host_kind')} "
      f"status={score.get('status')} correct={score.get('correct')} "
      f"optim_score={score.get('optim_score')} claimable={score.get('claimable')} "
      f"blocked_at={record.get('blocked_at')}")
EOF
