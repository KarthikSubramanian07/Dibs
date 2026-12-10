#!/usr/bin/env bash
# Model check the Dibs protocol with TLC.
#
#   ./run.sh              run every configuration in models/
#   ./run.sh Dibs Live    run only the named configurations
#   ./run.sh --list       list the configurations and what each must show
#
# Exit status is 0 only if every correct model passes and every broken model
# fails in exactly the way it is meant to. That makes it safe to run in CI.
#
# Environment:
#   TLC_WORKERS   worker threads (default 4)
#   TLC_HEAP_MB   Java heap in MB (default 1200)
#   TLA_TOOLS_JAR path to tla2tools.jar (default .tools/tla2tools.jar here,
#                 downloaded on first use and never committed)
#   TLC_OUT       where the full TLC logs go (default .out/ here)

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SPEC="$HERE/Dibs.tla"
MODELS="$HERE/models"
OUT="${TLC_OUT:-$HERE/.out}"
JAR="${TLA_TOOLS_JAR:-$HERE/.tools/tla2tools.jar}"
WORKERS="${TLC_WORKERS:-4}"
HEAP_MB="${TLC_HEAP_MB:-1200}"

# Pinned release of the TLA+ tools. The checksum guards against a changed or
# truncated download.
TLA_VERSION="v1.8.0"
TLA_URL="https://github.com/tlaplus/tlaplus/releases/download/$TLA_VERSION/tla2tools.jar"
TLA_SHA256="28db9aefb82351b746c3d87cfab58a9c82ae704ebcc9ee7544b79e68462d6f1b"

# name | what TLC must report
#   ok              no error
#   invariant:NAME  the invariant NAME is violated
#   property:NAME   the temporal property NAME is violated
RUNS=(
  "Dibs|ok"
  "NoHook|ok"
  "Dibs_4x3|ok"
  "Dibs_3x4|ok"
  "Witness_Handover|invariant:NeverHandedOver"
  "Broken_DoubleGrant|invariant:Exclusive"
  "Broken_SkipClaims|invariant:Claimed"
  "Broken_SkipFreshness|invariant:NoLostUpdate"
  "Broken_SkipCheck|invariant:Green"
  "Broken_UnpinnedLease|invariant:Claimed"
  "Broken_SloppySync|invariant:NoLostUpdate"
  "Live|ok"
  "Live_NoFairness|property:Live"
  "Live_StalledPass|property:Live"
)

if [[ "${1:-}" == "--list" ]]; then
  printf '%-24s %s\n' "CONFIGURATION" "MUST SHOW"
  for run in "${RUNS[@]}"; do
    printf '%-24s %s\n' "${run%%|*}" "${run##*|}"
  done
  exit 0
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

fetch_tools() {
  if [[ ! -f "$JAR" ]]; then
    echo "Downloading TLA+ tools $TLA_VERSION to $JAR"
    mkdir -p "$(dirname "$JAR")"
    curl -fsSL --retry 3 -o "$JAR.part" "$TLA_URL"
    mv "$JAR.part" "$JAR"
  fi
  local got
  got="$(sha256_of "$JAR")"
  if [[ "$got" != "$TLA_SHA256" ]]; then
    echo "error: $JAR has sha256 $got, expected $TLA_SHA256 ($TLA_VERSION)" >&2
    echo "       delete it and run again, or point TLA_TOOLS_JAR at the right file" >&2
    exit 2
  fi
}

command -v java >/dev/null 2>&1 || { echo "error: java not found" >&2; exit 2; }
fetch_tools
mkdir -p "$OUT"

# Which runs were asked for.
selected=()
if [[ $# -eq 0 ]]; then
  selected=("${RUNS[@]}")
else
  for want in "$@"; do
    found=""
    for run in "${RUNS[@]}"; do
      if [[ "${run%%|*}" == "$want" ]]; then found="$run"; fi
    done
    if [[ -z "$found" ]]; then
      echo "error: no configuration named '$want' (try --list)" >&2
      exit 2
    fi
    selected+=("$found")
  done
fi

# What TLC actually reported, in the same vocabulary as the RUNS table.
outcome_of() {
  local log="$1"
  if grep -q '^Model checking completed. No error has been found.' "$log"; then
    echo "ok"
  elif grep -q '^Error: Invariant .* is violated' "$log"; then
    sed -n 's/^Error: Invariant \(.*\) is violated.*/invariant:\1/p' "$log" | head -n 1
  elif grep -q '^Error: Temporal property .* was violated' "$log"; then
    sed -n 's/^Error: Temporal property \(.*\) was violated.*/property:\1/p' "$log" | head -n 1
  else
    echo "error"
  fi
}

# Leave no TLC process or scratch directory behind if the run is cut short.
meta=""
tlc_pid=""
cleanup() {
  if [[ -n "$tlc_pid" ]]; then kill "$tlc_pid" 2>/dev/null || true; fi
  if [[ -n "$meta" ]]; then rm -rf "$meta"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

failures=0
summary="$OUT/summary.tsv"
printf 'configuration\tmust show\tshowed\tverdict\tgenerated\tdistinct\tdepth\tseconds\n' > "$summary"

for run in "${selected[@]}"; do
  name="${run%%|*}"
  expect="${run##*|}"
  log="$OUT/$name.log"
  meta="$(mktemp -d "${TMPDIR:-/tmp}/dibs-tlc.XXXXXX")"

  # A model that must pass is explored in full, so a temporal property is
  # checked once at the end instead of again and again along the way.
  # A model that must fail is searched by one worker. Breadth-first search
  # with one worker reports a shortest counterexample for an invariant.
  workers="$WORKERS"
  lncheck="final"
  if [[ "$expect" != "ok" ]]; then
    workers=1
    lncheck="default"
  fi

  echo "== $name (must show: $expect)"
  start=$(date +%s)
  # TLC exits non-zero when it finds a violation, which is the expected
  # result for the broken models, so the status is judged from the log.
  java "-Xmx${HEAP_MB}m" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC \
    -workers "$workers" -lncheck "$lncheck" -difftrace -noGenerateSpecTE \
    -metadir "$meta" -config "$MODELS/$name.cfg" "$SPEC" > "$log" 2>&1 &
  tlc_pid=$!
  wait "$tlc_pid" || true
  tlc_pid=""
  seconds=$(( $(date +%s) - start ))
  rm -rf "$meta"
  meta=""

  got="$(outcome_of "$log")"
  generated="$(sed -n 's/^\([0-9]*\) states generated, .*/\1/p' "$log" | tail -n 1)"
  distinct="$(sed -n 's/^[0-9]* states generated, \([0-9]*\) distinct states found.*/\1/p' "$log" | tail -n 1)"
  depth="$(sed -n 's/^The depth of the complete state graph search is \([0-9]*\)\./\1/p' "$log" | tail -n 1)"

  if [[ "$got" == "$expect" ]]; then
    verdict="as expected"
  else
    verdict="UNEXPECTED"
    failures=$((failures + 1))
  fi
  echo "   showed: $got ($verdict), ${distinct:-?} distinct states, depth ${depth:-?}, ${seconds}s"
  echo "   log: $log"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$name" "$expect" "$got" "$verdict" "${generated:--}" "${distinct:--}" "${depth:--}" "$seconds" >> "$summary"
done

echo
if command -v column >/dev/null 2>&1; then
  column -t -s "$(printf '\t')" "$summary"
else
  cat "$summary"
fi

if [[ $failures -gt 0 ]]; then
  echo
  echo "$failures configuration(s) did not show what they must" >&2
  exit 1
fi
