#!/bin/sh
# Review fix round 1, local batch 2: the FINAL hardened mutexfifo (heartbeat, orphan drain).
cd "$(dirname "$0")/.." || exit 1
M="node scripts/matrix.mjs --local --tmo 8"
$M --mode mutexfifo --bursts 50 --shapes equal,mixed,uneven --targets worker --throughput --tp-n 120 --out out/matrix-local-mutexfifo2-worker.json > out/matrix-local-mutexfifo2-worker.log 2>&1
$M --mode mutexfifo --bursts 50 --shapes equal,mixed --targets do-rpc --throughput --tp-n 120 --out out/matrix-local-mutexfifo2-do.json > out/matrix-local-mutexfifo2-do.log 2>&1
node scripts/abort.mjs --local --reps 2 --mode mutexfifo --targets worker,do-rpc --scenarios overlap-only,single-abort,owner-abort-seq,holder-abort,waiters-abort,all-abort,stuck-holder --out out/abort-local-mutexfifo2.json > out/abort-local-mutexfifo2.log 2>&1
node scripts/zombie.mjs --reps 5 > out/zombie-local.log 2>&1
echo finished > out/fix-local2-done
