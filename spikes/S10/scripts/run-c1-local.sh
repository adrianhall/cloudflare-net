#!/bin/sh
# Round-3 C1 local soak: 1500 mixed + 1500 equal bursts of K=16 on the current mutexfifo build, under caffeinate -dimsu (no display/idle/system sleep).
cd "$(dirname "$0")/.." || exit 1
caffeinate -dimsu node scripts/soak.mjs --local --shape mixed --bursts 1500 --out out/soak-local-mixed.json > out/soak-local-mixed.log 2>&1
caffeinate -dimsu node scripts/soak.mjs --local --shape equal --bursts 1500 --out out/soak-local-equal.json > out/soak-local-equal.log 2>&1
echo done > out/c1-local-done
