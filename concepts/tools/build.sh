#!/bin/bash
# Copy the scene source into a Bloodshot checkout and build it. usage: build.sh <bloodshot checkout>
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$1/src/examples/studies/concepts"
rsync -a --delete "$here/src/" "$1/src/examples/studies/concepts/"
cd "$1" && ./scripts/bloodshot build concepts
