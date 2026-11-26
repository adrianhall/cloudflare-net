#!/bin/sh
# Round-2 stress of the final build (live-holder-safe orphan rule), under caffeinate (a macOS sleep once looked like a hang, see the result doc §13).
cd "$(dirname "$0")/.." || exit 1
caffeinate -i node scripts/matrix.mjs --local --mode mutexfifo --ks 16 --bursts 400 --shapes mixed --targets worker --xq "&lt=4000&ht=3000" --tmo 8 --early 100000 --out out/stress2-mixed.json > out/stress2-mixed.log 2>&1
caffeinate -i node scripts/matrix.mjs --local --mode mutexfifo --ks 16 --bursts 200 --shapes equal --targets worker --xq "&lt=4000&ht=3000" --tmo 8 --early 100000 --out out/stress2-equal.json > out/stress2-equal.log 2>&1
echo done > out/stress2-done
