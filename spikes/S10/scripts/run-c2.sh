#!/bin/sh
# Round-3 C2 controls, deployed, 3 reps each: c (full path, c2), a (RECYCLE=0, c2nr), b (forced recycle, c2nr). Sequential.
cd "$(dirname "$0")/.." || exit 1
U2=$(cd out/deploy-c2 && SPIKE_WORKER=cfnet-s10-c2 npx spike url)
UN=$(cd out/deploy-c2nr && SPIKE_WORKER=cfnet-s10-c2nr npx spike url)
caffeinate -dimsu node scripts/c2.mjs --url "$U2" --control c --reps 3 --out out/c2-c.json > out/c2-c.log 2>&1
caffeinate -dimsu node scripts/c2.mjs --url "$UN" --control a --reps 3 --out out/c2-a.json > out/c2-a.log 2>&1
caffeinate -dimsu node scripts/c2.mjs --url "$UN" --control b --reps 3 --out out/c2-b.json > out/c2-b.log 2>&1
echo done > out/c2-done
