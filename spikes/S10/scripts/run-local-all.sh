#!/bin/sh
# Full local matrix: every mode in turn (sequential: all modes share the cf build output). Usage: scripts/run-local-all.sh [bursts]
cd "$(dirname "$0")/.." || exit 1
B=${1:-50}
mkdir -p out results
for m in pump mutex mutexpoll keepalive ctx gate; do
  node scripts/matrix.mjs --local --mode $m --bursts "$B" --throughput --out "out/matrix-local-$m.json" > "out/matrix-local-$m.log" 2>&1
done
echo finished > out/matrix-local-done
