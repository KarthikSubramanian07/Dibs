#!/usr/bin/env bash
# Two agents, one Python file, one coordinator. A few seconds.
#
#   cargo build --release -p dibs-cli
#   (cd simon && go build -o simon ./cmd/simon)
#   docs/two-agents.sh
#
# ann calls dibs on price(). bob asks for price() too, is told who holds it
# and what is free nearby, and takes tax() instead. Both land through the
# gate, which merges each change onto the trunk and runs a check on the
# result. Then the receipts are verified from the coordinator's public key.
#
# Everything happens in a temporary directory, which is deleted at the end.
# Set KEEP=1 to keep it. Needs git, python3 and perl.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dibs_bin="${DIBS_BIN:-$root/target/release/dibs}"
simon_bin="${SIMON:-$root/simon/simon}"
port="${PORT:-7420}"
for b in "$dibs_bin" "$simon_bin"; do
  test -x "$b" || { echo "missing $b: build it first (see the top of this file)" >&2; exit 1; }
done

work="$(mktemp -d)"
cleanup() {
  kill "${simon_pid:-0}" 2>/dev/null || true
  if [ "${KEEP:-0}" = 1 ]; then echo "kept $work"; else rm -rf "$work"; fi
}
trap cleanup EXIT
cd "$work"
export GIT_AUTHOR_NAME=seed GIT_AUTHOR_EMAIL=seed@example.com
export GIT_COMMITTER_NAME=seed GIT_COMMITTER_EMAIL=seed@example.com

# A repository with two functions. simon wants a bare repository, so the
# agents work in worktrees of it.
git init -q -b main seed
cat > seed/shop.py <<'PY'
def price(item):
    return item["cents"] / 100


def tax(amount):
    return amount * 0.08
PY
git -C seed add shop.py
git -C seed commit -qm "Add the shop"
git clone -q --bare seed repo.git
git -C repo.git worktree add -q ../ann -b ann main
git -C repo.git worktree add -q ../bob -b bob main

"$simon_bin" --repo repo.git --dibs "$dibs_bin" --check 'python3 -c "import shop"' \
  --listen "127.0.0.1:$port" > simon.log 2>&1 &
simon_pid=$!
export DIBS_URL="http://127.0.0.1:$port"
for _ in $(seq 50); do curl -sf "$DIBS_URL/v1/healthz" >/dev/null && break; sleep 0.2; done

dibs() { "$dibs_bin" "$@"; }
eval "$(cd ann && dibs join ann)"; ann=("$DIBS_AGENT" "$DIBS_TOKEN")
eval "$(cd bob && dibs join bob)"; bob=("$DIBS_AGENT" "$DIBS_TOKEN")
as_ann() { (cd ann && DIBS_AGENT=${ann[0]} DIBS_TOKEN=${ann[1]} dibs "$@"); }
as_bob() { (cd bob && DIBS_AGENT=${bob[0]} DIBS_TOKEN=${bob[1]} dibs "$@"); }

echo "--- ann calls dibs on price"
as_ann call price -m "Round prices to whole cents"
echo "--- bob asks for price too"
as_bob call price -m "Add a discount" || true
echo "--- bob takes tax instead"
as_bob call tax -m "Make the rate a parameter"

perl -pi -e 's|return item\["cents"\] / 100|return round(item["cents"] / 100, 2)|' ann/shop.py
perl -pi -e 's|def tax\(amount\):|def tax(amount, rate=0.08):|; s|amount \* 0\.08|amount * rate|' bob/shop.py

echo "--- both land through the gate"
as_ann land -m "Round prices"
as_bob land -m "Make the tax rate a parameter"

echo "--- the trunk now"
git -C repo.git show main:shop.py
echo "--- the receipts, checked against simon's public key"
dibs receipt verify "$DIBS_URL" --pubkey "$DIBS_URL"
