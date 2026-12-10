#!/usr/bin/env bash
# Builds the site in static mode and deploys it to Cloudflare Pages as the
# project `dibs` (https://dibs.pages.dev), production branch main.
#
# Static mode means no coordinator behind the site: it reads the static
# /v1/healthz file, finds no live daemon, and replays the recorded runs that
# the build copied in from results/.
#
#   scripts/deploy-pages.sh            build, create the project if needed, deploy
#   scripts/deploy-pages.sh --dry-run  build and check, print what would run, deploy nothing
#   scripts/deploy-pages.sh --no-build deploy the existing web/dist as it is
#
# Credentials, either of:
#   CLOUDFLARE_API_TOKEN (Pages edit) and CLOUDFLARE_ACCOUNT_ID in the environment
#   a prior `npx wrangler login` on this machine
#
# Environment:
#   PAGES_PROJECT     project name (default: dibs)
#   PAGES_BRANCH      branch to deploy as; the production branch makes it live
#                     at the clean URL (default: main)
#   SITE_URL          public address baked into canonical links (default:
#                     https://$PAGES_PROJECT.pages.dev)
#   WRANGLER_VERSION  exact wrangler version run through npx (default below)

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

project="${PAGES_PROJECT:-dibs}"
branch="${PAGES_BRANCH:-main}"
wrangler_version="${WRANGLER_VERSION:-4.170.0}"
export SITE_URL="${SITE_URL:-https://$project.pages.dev}"

dry_run=0
build=1
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --no-build) build=0 ;;
    -h|--help) sed -n '2,24p' "$0"; exit 0 ;;
    *) echo "deploy-pages: unknown argument $arg" >&2; exit 2 ;;
  esac
done

say() { echo "deploy-pages: $*" >&2; }
wrangler() { npx --yes "wrangler@$wrangler_version" "$@"; }

if [ "$build" = 1 ]; then
  # DIBS_URL only affects the dev server proxy; unset it anyway so nothing
  # in the build can point the site at a live daemon.
  say "building web/dist for $SITE_URL"
  (cd web && unset DIBS_URL && pnpm install --frozen-lockfile && pnpm build)
fi

# The checks that make a static deploy safe to ship.
dist="web/dist"
test -f "$dist/index.html" || { say "error: $dist/index.html is missing"; exit 1; }
test -f "$dist/v1/healthz" || test -f "$dist/v1/healthz.json" || say "warning: no static $dist/v1/healthz; the site may try to reach a daemon"
commit="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
dirty=""
if ! git diff --quiet HEAD -- web results 2>/dev/null; then dirty=" (with uncommitted changes in web/ or results/)"; fi
echo "$commit" > "$dist/BUILD_COMMIT.txt"
files="$(find "$dist" -type f | wc -l | tr -d ' ')"
size="$(du -sh "$dist" | cut -f1)"
say "$dist: $files files, $size, commit ${commit:0:12}$dirty"

# Pages rejects any single file over 25 MiB.
big="$(find "$dist" -type f -size +25M)"
if [ -n "$big" ]; then say "error: files over the 25 MiB Pages limit:"; echo "$big" >&2; exit 1; fi

deploy=(pages deploy "$dist" --project-name "$project" --branch "$branch" --commit-hash "$commit" --commit-dirty="$([ -n "$dirty" ] && echo true || echo false)")
create=(pages project create "$project" --production-branch "$branch")

if [ "$dry_run" = 1 ]; then
  say "dry run, nothing deployed. Would run:"
  echo "  npx wrangler@$wrangler_version ${create[*]}   (only if the project does not exist)"
  echo "  npx wrangler@$wrangler_version ${deploy[*]}"
  exit 0
fi

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  say "CLOUDFLARE_API_TOKEN is not set; using the login from \`npx wrangler login\`"
fi

if ! wrangler pages project list 2>/dev/null | grep -qE "(^|[[:space:]│|])$project([[:space:]│|]|$)"; then
  say "creating Pages project $project (production branch $branch)"
  wrangler "${create[@]}"
fi

wrangler "${deploy[@]}"
say "deployed; production URL https://$project.pages.dev (live when branch $branch is the production branch)"
