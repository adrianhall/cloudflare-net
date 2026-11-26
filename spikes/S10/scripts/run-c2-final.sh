#!/bin/sh
# Round-3 review fixes, C2 on the hardened build (Worker cfnet-s10-c2h, Workers Logs on): stuck-holder runs (3 x 30 attempts, every request and probe carries a rid) and controls b and c (3 reps each).
cd "$(dirname "$0")/.." || exit 1
U=$(cd out/deploy-c2h && SPIKE_WORKER=cfnet-s10-c2h npx spike url)
for i in 1 2 3; do caffeinate -dimsu node scripts/stuck-deployed.mjs --url "$U" --attempts 30 --out out/c2h-stuck-run$i.json > out/c2h-stuck-run$i.log 2>&1; done
caffeinate -dimsu node scripts/c2.mjs --url "$U" --control b --reps 3 --out out/c2h-b.json > out/c2h-b.log 2>&1
caffeinate -dimsu node scripts/c2.mjs --url "$U" --control c --reps 3 --out out/c2h-c.json > out/c2h-c.log 2>&1
echo done > out/c2h-done
