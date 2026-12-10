#!/usr/bin/env bash
# Build step for the Replit deployment (see .replit). Puts three things in
# place for scripts/replit-run.sh:
#
#   bin/simon     the coordinator
#   bin/dibs      the CLI (optional; simon uses it as the merge driver)
#   web/dist/     the built site
#
# By default it downloads them from a GitHub release of this repository
# (the rolling `edge` prerelease unless DIBS_RELEASE names another tag) and
# checks every file against the release's SHA256SUMS. If the download or a
# checksum fails, it builds from source with whatever toolchains are on PATH.
#
# Environment:
#   DIBS_RELEASE          release tag to download (default: edge)
#   DIBS_REPO             owner/name on GitHub (default: KarthikSubramanian07/Dibs)
#   DIBS_RELEASE_URL      base URL of the release files, for a mirror (default:
#                         https://github.com/$DIBS_REPO/releases/download/$DIBS_RELEASE)
#   DIBS_SUMS_SHA256      if set, the expected SHA-256 of SHA256SUMS itself, which
#                         pins the download to one exact build
#   DIBS_FROM_SOURCE=1    skip the download and build from source
#   DIBS_BUILD_DIR        where downloads are unpacked (default: a temporary dir)
#
# The body is one function so bash has read the whole file before anything
# it runs could change it on disk.

main() {
  set -euo pipefail

  local root
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  cd "$root"

  local release="${DIBS_RELEASE:-edge}"
  local repo="${DIBS_REPO:-KarthikSubramanian07/Dibs}"
  local base="${DIBS_RELEASE_URL:-https://github.com/$repo/releases/download/$release}"

  mkdir -p bin

  if [ "${DIBS_FROM_SOURCE:-0}" != "1" ] && download "$base"; then
    say "installed release $release from $repo"
  else
    say "building from source"
    from_source
  fi

  test -x bin/simon || { say "error: bin/simon is missing"; return 1; }
  test -f web/dist/index.html || { say "error: web/dist/index.html is missing"; return 1; }
  say "ready: $(cat web/dist/BUILD_COMMIT.txt 2>/dev/null || echo 'commit unknown')"
}

say() { echo "replit-build: $*" >&2; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Downloads the release files into a scratch directory, verifies them, and
# only then moves them into place. Returns non-zero, leaving the tree as it
# was, on any failure.
download() {
  local base="$1"
  local arch
  arch="$(uname -sm)"
  if [ "$arch" != "Linux x86_64" ]; then
    say "release binaries are linux-amd64 and this is $arch"
    return 1
  fi
  command -v curl >/dev/null 2>&1 || { say "curl not found"; return 1; }

  local dir="${DIBS_BUILD_DIR:-}"
  if [ -z "$dir" ]; then dir="$(mktemp -d)"; fi
  mkdir -p "$dir"

  fetch() { curl -fsSL --retry 3 --connect-timeout 10 -o "$dir/$1" "$base/$1"; }

  fetch SHA256SUMS || { say "no SHA256SUMS at $base"; return 1; }
  if [ -n "${DIBS_SUMS_SHA256:-}" ]; then
    local got
    got="$(sha256_of "$dir/SHA256SUMS")"
    if [ "$got" != "$DIBS_SUMS_SHA256" ]; then
      say "SHA256SUMS has sha256 $got, expected $DIBS_SUMS_SHA256"
      return 1
    fi
  fi

  local wanted=(simon-linux-amd64 dibs-web-dist.tar.gz)
  if grep -q ' dibs-linux-amd64$' "$dir/SHA256SUMS"; then wanted+=(dibs-linux-amd64); fi

  local name expect got
  for name in "${wanted[@]}"; do
    fetch "$name" || { say "download of $name failed"; return 1; }
    expect="$(awk -v n="$name" '$2 == n || $2 == "*"n { print $1 }' "$dir/SHA256SUMS")"
    got="$(sha256_of "$dir/$name")"
    if [ -z "$expect" ] || [ "$got" != "$expect" ]; then
      say "checksum mismatch for $name (got $got, expected ${expect:-nothing})"
      return 1
    fi
  done

  # Everything checked out; install it.
  rm -rf "$dir/web" && mkdir -p "$dir/web"
  tar -xzf "$dir/dibs-web-dist.tar.gz" -C "$dir/web"
  test -f "$dir/web/dist/index.html" || { say "web tarball has no dist/index.html"; return 1; }
  rm -rf web/dist
  mv "$dir/web/dist" web/dist
  install -m 0755 "$dir/simon-linux-amd64" bin/simon
  if [ -f "$dir/dibs-linux-amd64" ]; then install -m 0755 "$dir/dibs-linux-amd64" bin/dibs; fi
  return 0
}

# Builds with the toolchains that exist. simon and the site are required;
# dibs is built only when cargo is present.
from_source() {
  command -v go >/dev/null 2>&1 || { say "error: go not found, cannot build simon"; return 1; }
  (cd simon && CGO_ENABLED=0 go build -trimpath -o ../bin/simon ./cmd/simon)

  if command -v cargo >/dev/null 2>&1; then
    cargo build --release --locked -p dibs-cli
    install -m 0755 target/release/dibs bin/dibs
  else
    say "cargo not found, skipping dibs (simon falls back to git's own merge)"
  fi

  command -v pnpm >/dev/null 2>&1 || { say "error: pnpm not found, cannot build the site"; return 1; }
  (cd web && pnpm install --frozen-lockfile && pnpm build)
  git rev-parse HEAD > web/dist/BUILD_COMMIT.txt 2>/dev/null || echo unknown > web/dist/BUILD_COMMIT.txt
}

main "$@"; exit $?
