#!/bin/sh
# Local root-cause traces and "permanent wedge" attempts (fresh cf dev per scenario). Sequential: one build directory.
cd "$(dirname "$0")/.." || exit 1
node scripts/rootcause.mjs > out/rootcause.log 2>&1
node scripts/wedge.mjs --local --mode pump --targets worker,do-rpc --reps 2 --out out/wedge-local-pump.json > out/wedge-local-pump.log 2>&1
node scripts/wedge.mjs --local --mode mutexlinger --targets worker --reps 2 --out out/wedge-local-mutexlinger.json > out/wedge-local-mutexlinger.log 2>&1
node scripts/wedge.mjs --local --mode ctx --targets worker --reps 2 --out out/wedge-local-ctx.json > out/wedge-local-ctx.log 2>&1
echo finished > out/wedge-local-done
