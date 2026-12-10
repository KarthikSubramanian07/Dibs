#!/usr/bin/env bash
# Run step for the Replit deployment (see .replit), also fine on any Linux or
# macOS box after scripts/replit-build.sh.
#
# Starts `simon house` on $PORT, serving the site from web/dist and the
# recorded runs from runs/published. If this simon has no `house` command
# yet, it serves web/dist as plain static files instead, which is what the
# site is built to do: with no coordinator behind it, it replays recorded
# runs.
#
# Environment:
#   PORT    port to listen on, on all interfaces (default 8080, which .replit
#           maps to external port 80)
#   SIMON   path to the simon binary (default bin/simon, then simon on PATH)
#   DIBS_BIN  path to the dibs binary (default bin/dibs, then dibs on PATH)

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

port="${PORT:-8080}"
web="web/dist"
runs="runs/published"

say() { echo "replit-run: $*" >&2; }

test -f "$web/index.html" || { say "error: $web/index.html is missing; run scripts/replit-build.sh first"; exit 1; }

simon="${SIMON:-}"
if [ -z "$simon" ]; then
  if [ -x bin/simon ]; then simon="bin/simon"; else simon="$(command -v simon || true)"; fi
fi

# True when this simon has the house command: its help must list a port
# flag. A simon without the command rejects the extra word and exits; the
# timeout is there in case a future one does something slower instead.
has_house() {
  [ -n "$simon" ] || return 1
  local t=()
  if command -v timeout >/dev/null 2>&1; then t=(timeout 5); elif command -v gtimeout >/dev/null 2>&1; then t=(gtimeout 5); fi
  local help
  help="$(${t[@]+"${t[@]}"} "$simon" house -h 2>&1 </dev/null || true)"
  grep -qE -- '-{1,2}port\b' <<<"$help"
}

# simon house checks every landing with the dibs CLI, so it needs one.
dibs="${DIBS_BIN:-}"
if [ -z "$dibs" ]; then
  if [ -x bin/dibs ]; then dibs="$root/bin/dibs"; else dibs="$(command -v dibs || true)"; fi
fi

if has_house && [ -n "$dibs" ]; then
  args=(house --port "$port" --web "$web" --dibs "$dibs")
  if [ -d "$runs" ]; then args+=(--runs "$runs"); else say "no $runs directory; starting without recorded runs"; fi
  say "exec $simon ${args[*]}"
  exec "$simon" "${args[@]}"
fi

if [ -z "$dibs" ]; then say "no dibs binary (bin/dibs, \$DIBS_BIN or PATH), which simon house needs"; fi
say "simon house is not available; serving $web as static files on port $port"
command -v node >/dev/null 2>&1 || { say "error: node not found for the static fallback"; exit 1; }
exec node scripts/serve-dist.mjs "$web" "$port"
