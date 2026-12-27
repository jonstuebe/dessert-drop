#!/bin/bash
# Copy the scene source into a Bloodshot checkout, build it and render one look.
# With Open Image Denoise under <checkout>/.toolchain/oidn-local, finals need far fewer samples:
#   BLOODSHOT_OIDN_PREFIX=$PWD/.toolchain/oidn-local ./scripts/install-oidn.sh
# usage: shoot.sh <bloodshot checkout> <look 1-4> <out dir> [WxH] [spp]
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
studio="$1"; look="$2"; out="$3"; size="${4:-540x1110}"; spp="${5:-48}"
mkdir -p "$studio/src/examples/studies/concepts" "$out"
rsync -a --delete "$here/src/" "$studio/src/examples/studies/concepts/"
cd "$studio"
./scripts/bloodshot build concepts
oidn="$studio/.toolchain/oidn-local/oidn/lib/libOpenImageDenoise.dylib"
if [[ -f "$oidn" ]]; then export BLOODSHOT_OIDN_LIB="$oidn" BLOODSHOT_DENOISE=oidn; fi
BLOODSHOT_SPP="$spp" ./target/concepts --size "$size" --scale 1 --stills "$out" --at f0 --set look="$look"
