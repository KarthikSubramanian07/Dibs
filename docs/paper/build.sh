#!/usr/bin/env bash
# Rebuild the paper from the repository's result files.
#
#   docs/paper/build.sh            numbers, figures, SOURCES.md, paper.pdf, page images
#   docs/paper/build.sh --no-png   skip the page images
#
# Needs uv (for the Python environment in model/), typst, and for page images
# pdftoppm (poppler). Rerun it whenever results/ changes: pending results
# (the replay fleet, the task-surface test, the live experiment) appear in the
# paper as soon as their files exist.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
cd "$root"

uv run --project model python docs/paper/make_inputs.py
typst compile --root . docs/paper/paper.typ docs/paper/paper.pdf

pages="$(pdfinfo docs/paper/paper.pdf 2>/dev/null | awk '/^Pages:/ {print $2}' || true)"
echo "docs/paper/paper.pdf: ${pages:-?} pages"

if [[ "${1:-}" != "--no-png" ]] && command -v pdftoppm >/dev/null; then
  rm -rf docs/paper/build/pages
  mkdir -p docs/paper/build/pages
  pdftoppm -r 90 -png docs/paper/paper.pdf docs/paper/build/pages/page
  echo "page images: docs/paper/build/pages/"
fi
