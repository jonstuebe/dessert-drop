#!/usr/bin/env bash
# Builds the comparison harness (blood/physics + harness/) to wasm: build.sh OUT.wasm
# Needs blood 0.0.21 and wasm-ld: set BLOOD_WASM_LD, or have Rust installed (its rust-lld works
# under the name wasm-ld).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
if [ -z "${BLOOD_WASM_LD:-}" ]; then
	lld="$(find "$HOME/.rustup/toolchains" -name rust-lld -type f 2>/dev/null | head -1)"
	[ -n "$lld" ] || { echo "wasm-ld not found: set BLOOD_WASM_LD" >&2; exit 1; }
	mkdir "$work/bin"
	ln -s "$lld" "$work/bin/wasm-ld"
	export BLOOD_WASM_LD="$work/bin/wasm-ld"
fi
mkdir "$work/ws"
cp -R "$root/blood/physics" "$work/ws/physics"
cp -R "$here/harness" "$work/ws/harness"
echo 'Workspace { members: ["physics", "harness"], toolchain: "0.0.21" }' >"$work/ws/workspace.blood"
cd "$work/ws"
blood build harness --target wasm32-unknown-unknown --emit cdylib -o "$out"
