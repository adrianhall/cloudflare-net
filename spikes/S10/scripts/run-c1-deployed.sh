#!/bin/sh
# Round-3 C1 deployed soak against cfnet-s10-soak (stateless Worker, mutexfifo, RECYCLE=1): 1500 mixed + 1500 equal bursts of K=16.
cd "$(dirname "$0")/.." || exit 1
U=$(cd out/deploy-soak && SPIKE_WORKER=cfnet-s10-soak npx spike url)
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape mixed --bursts 1500 --out out/soak-deployed-mixed.json > out/soak-deployed-mixed.log 2>&1
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape equal --bursts 1500 --out out/soak-deployed-equal.json > out/soak-deployed-equal.log 2>&1
echo done > out/c1-deployed-done
