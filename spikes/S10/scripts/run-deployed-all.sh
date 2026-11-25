#!/bin/sh
# Deployed matrix for the given modes, in parallel (each mode is its own Worker). Usage: scripts/run-deployed-all.sh [bursts] mode...
cd "$(dirname "$0")/.." || exit 1
B=$1; shift
mkdir -p out
for m in "$@"; do
  U=$(cd "out/deploy-$m" && SPIKE_WORKER="cfnet-s10-$m" npx spike url)
  (node scripts/matrix.mjs --url "$U" --mode "$m" --bursts "$B" --throughput --tp-n 120 --out "out/matrix-deployed-$m.json" > "out/matrix-deployed-$m.log" 2>&1; echo done > "out/matrix-deployed-$m.done") &
done
wait
