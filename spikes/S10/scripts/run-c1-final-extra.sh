#!/bin/sh
# Round-3 review fixes, deployed extras on the final build: (1) fallback sub-soak, K=16, one stuck holder injected in 10 % of the bursts; (2) contention soak, K=64 (about 4 requests per isolate on average, groups of >= 8 on one isolate common).
cd "$(dirname "$0")/.." || exit 1
U=$(cd out/deploy-soak && SPIKE_WORKER=cfnet-s10-soak npx spike url)
BF=out/deploy-soak/worker/build-info.generated.mjs
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape equal --bursts 300 --stuck-rate 0.1 --build-file "$BF" --out out/final-deployed-stuck.json > out/final-deployed-stuck.log 2>&1
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape equal --bursts 400 --k 64 --build-file "$BF" --out out/final-deployed-k64.json > out/final-deployed-k64.log 2>&1
echo done > out/final-extra-done
