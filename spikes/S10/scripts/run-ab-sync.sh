#!/bin/sh
# A/B: do sync calls that bypass the lock cause the rare stuck-holder events under mixed load? Local, K=16 mixed, short timeouts so a stuck holder shows quickly.
cd "$(dirname "$0")/.." || exit 1
for m in mutexfifo mutexfifo-all; do
  node scripts/matrix.mjs --local --mode $m --ks 16 --bursts 300 --shapes mixed --targets worker --xq "&lt=4000&ht=3000" --tmo 8 --early 1000 --out out/ab-$m.json > out/ab-$m.log 2>&1
done
echo done > out/ab-done
