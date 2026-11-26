#!/bin/sh
# Round-3 C1 confirmation soak of the PATCHED build (scheduler fallback + heartbeat rescue): local 500 mixed + 500 equal; deployed (cfnet-s10-soak, redeployed) 500 + 500.
cd "$(dirname "$0")/.." || exit 1
U=$(cd out/deploy-soak && SPIKE_WORKER=cfnet-s10-soak npx spike url)
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape mixed --bursts 500 --out out/soakp-deployed-mixed.json > out/soakp-deployed-mixed.log 2>&1 &
caffeinate -dimsu node scripts/soak.mjs --local --shape mixed --bursts 500 --out out/soakp-local-mixed.json > out/soakp-local-mixed.log 2>&1
wait
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape equal --bursts 500 --out out/soakp-deployed-equal.json > out/soakp-deployed-equal.log 2>&1 &
caffeinate -dimsu node scripts/soak.mjs --local --shape equal --bursts 500 --out out/soakp-local-equal.json > out/soakp-local-equal.log 2>&1
wait
echo done > out/c1-patched-done
