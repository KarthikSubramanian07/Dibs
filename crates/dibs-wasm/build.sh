#!/bin/sh
# Build the browser receipt verifier with wasm-pack.
#
#   crates/dibs-wasm/build.sh [OUT_DIR]
#
# OUT_DIR defaults to crates/dibs-wasm/pkg. A relative OUT_DIR is taken from
# the directory the script is called from. The directory receives an ES module
# for browsers (wasm-pack target "web"):
#
#   dibs_wasm.js          the module to import
#   dibs_wasm_bg.wasm     the WebAssembly binary it loads
#   dibs_wasm.d.ts        TypeScript types
#   package.json          so the directory can be used as a package
#
# Needs: a Rust toolchain with the wasm32-unknown-unknown target, and
# wasm-pack. wasm-pack fetches wasm-bindgen and wasm-opt on first use.
set -eu

crate_dir=$(cd "$(dirname "$0")" && pwd)
out_dir=${1:-"$crate_dir/pkg"}
mkdir -p "$out_dir"
out_dir=$(cd "$out_dir" && pwd)

if ! command -v wasm-pack >/dev/null 2>&1; then
    echo "build.sh: wasm-pack is not installed. See https://github.com/wasm-bindgen/wasm-pack" >&2
    exit 1
fi

# The workspace's release profile is tuned for the speed of the native tools.
# A module that every visitor downloads should be small instead. Cargo reads
# profile settings from the environment, so these apply to this build only
# and the workspace manifest stays as it is.
export CARGO_PROFILE_RELEASE_OPT_LEVEL=s
export CARGO_PROFILE_RELEASE_LTO=fat
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
export CARGO_PROFILE_RELEASE_PANIC=abort
# No stripping by rustc: wasm-opt reads the list of WebAssembly features the
# module uses from a section that stripping would remove. wasm-opt drops the
# names and debug sections itself.
export CARGO_PROFILE_RELEASE_STRIP=false
# Leave room for other builds on a small machine. Override by setting it.
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}"

wasm-pack build "$crate_dir" \
    --release \
    --target web \
    --out-dir "$out_dir" \
    --out-name dibs_wasm

wasm="$out_dir/dibs_wasm_bg.wasm"
echo "build.sh: wrote $out_dir"
echo "build.sh: dibs_wasm_bg.wasm is $(wc -c < "$wasm" | tr -d ' ') bytes, $(gzip -9 -c "$wasm" | wc -c | tr -d ' ') bytes gzipped"
