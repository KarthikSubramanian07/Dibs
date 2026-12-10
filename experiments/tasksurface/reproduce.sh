#!/usr/bin/env bash
# Reproduce every number in results/tasksurface from scratch.
#
#   experiments/tasksurface/reproduce.sh            # everything (about 5 minutes)
#   SKIP_DYNAMIC=1 experiments/tasksurface/reproduce.sh   # static runs, verdict, figures only
#
# Needs: python3 (3.12 or newer, standard library only), git, cargo (to build
# the dibs indexer if target/release/dibs is missing), and for the runtime
# check clang with llvm-profdata and llvm-cov (Xcode command line tools on
# macOS). Downloads the pinned benchmark and upstream sources once into
# $TASKSURFACE_CACHE (default ~/.cache/dibs-tasksurface) and checks each
# against its sha256 before use.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
OUT="$REPO/results/tasksurface"
export TASKSURFACE_CACHE="${TASKSURFACE_CACHE:-$HOME/.cache/dibs-tasksurface}"
PREREG_CODE_COMMIT=3059a79   # the pipeline exactly as pre-registered
cd "$HERE"

echo "== 1. Pre-registered run (code from $PREREG_CODE_COMMIT, hashes in prereg.json)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/tasksurface"
for f in graph index metrics run sources surface workloads; do
  git -C "$REPO" show "$PREREG_CODE_COMMIT:experiments/tasksurface/tasksurface/$f.py" > "$TMP/tasksurface/$f.py"
done
python3 - "$TMP/tasksurface" "$OUT/prereg.json" <<'EOF'
import hashlib, json, sys
from pathlib import Path
want = json.load(open(sys.argv[2]))["inputs"]["code_sha256_at_prereg"]
for path, digest in want.items():
    got = hashlib.sha256((Path(sys.argv[1]) / Path(path).name).read_bytes()).hexdigest()
    assert got == digest, f"{path}: {got} != {digest}"
print("   code matches the pre-registered hashes")
EOF
# run.py finds the repository from its own location, so point it at this one.
sed -i.bak "s|REPO = Path(__file__).resolve().parents\[3\]|REPO = Path('$REPO')|" "$TMP/tasksurface/run.py"
# The pre-registered depth-limited reach depends on set order (fixed later, see
# the README); a fixed hash seed makes its secondary numbers repeatable.
(cd "$TMP" && PYTHONHASHSEED=0 python3 -m tasksurface.run --out "$OUT/prereg_run")

echo "== 2. Run after the correction (current code)"
python3 -m tasksurface.run --out "$OUT"

if [ -z "${SKIP_DYNAMIC:-}" ]; then
  echo "== 3. Runtime check: Git with source coverage"
  GITBUILD="$TASKSURFACE_CACHE/gitbuild-coverage"
  if [ ! -x "$GITBUILD/git" ]; then
    python3 -c "from tasksurface import sources; print(sources.source('git'))" > "$TMP/gitsrc"
    rm -rf "$GITBUILD" && cp -R "$(cat "$TMP/gitsrc")" "$GITBUILD"
    nice -n 10 make -C "$GITBUILD" -j4 git NO_GETTEXT=1 NO_PERL=1 NO_PYTHON=1 NO_TCLTK=1 NO_RUST=1 \
      CFLAGS="-O0 -g -fprofile-instr-generate -fcoverage-mapping" LDFLAGS="-fprofile-instr-generate" > "$TMP/gitbuild.log"
  fi
  python3 -m tasksurface.dynamic git --git-build "$GITBUILD" --repo "$REPO"
  echo "== 4. Runtime check: SQLGlot with sys.monitoring"
  python3 -m tasksurface.dynamic sqlglot
fi

echo "== 5. Verdict, figures, tests"
python3 -m tasksurface.verdict
python3 -m tasksurface.figures
python3 -m unittest discover -s tests
