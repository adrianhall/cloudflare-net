#!/bin/sh
# Round-3 review fixes: C1 on the FINAL (hardened, stamped) build. Local 1500 mixed + 1500 equal bursts of K=16 under caffeinate -dimsu; deployed (cfnet-s10-soak) 1500 mixed + 1500 equal + 600 equal bursts with 5 % of the requests aborted mid-call (exercises the scheduler fallback).
cd "$(dirname "$0")/.." || exit 1
U=$(cd out/deploy-soak && SPIKE_WORKER=cfnet-s10-soak npx spike url)
BF=out/deploy-soak/worker/build-info.generated.mjs
(
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape mixed --bursts 1500 --build-file "$BF" --out out/final-deployed-mixed.json > out/final-deployed-mixed.log 2>&1
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape equal --bursts 1500 --build-file "$BF" --out out/final-deployed-equal.json > out/final-deployed-equal.log 2>&1
caffeinate -dimsu node scripts/soak.mjs --url "$U" --shape equal --bursts 600 --abort-rate 0.05 --build-file "$BF" --out out/final-deployed-abort.json > out/final-deployed-abort.log 2>&1
echo done > out/final-deployed-done
) &
caffeinate -dimsu node scripts/soak.mjs --local --shape mixed --bursts 1500 --out out/final-local-mixed.json > out/final-local-mixed.log 2>&1
caffeinate -dimsu node scripts/soak.mjs --local --shape equal --bursts 1500 --out out/final-local-equal.json > out/final-local-equal.log 2>&1
echo done > out/final-local-done
wait
