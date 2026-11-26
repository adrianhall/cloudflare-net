#!/bin/sh
# Review fix round 1, deployed batch for cfnet-s10-mutexfifo (sequential on this Worker: concurrent tests contaminate each other).
cd "$(dirname "$0")/.." || exit 1
U=$(cd out/deploy-mutexfifo && SPIKE_WORKER=cfnet-s10-mutexfifo npx spike url)
node scripts/matrix.mjs --url "$U" --mode mutexfifo --bursts 50 --shapes equal,mixed --targets worker,do-rpc --throughput --tp-n 120 --tmo 12 --out out/matrix-deployed-mutexfifo2.json > out/matrix-deployed-mutexfifo2.log 2>&1
node scripts/abort.mjs --url "$U" --mode mutexfifo --targets worker --reps 3 --scenarios overlap-only,single-abort,owner-abort-seq,holder-abort,waiters-abort,all-abort,stuck-holder --out out/abort-deployed-mutexfifo2-worker.json > out/abort-deployed-mutexfifo2-worker.log 2>&1
node scripts/abort.mjs --url "$U" --mode mutexfifo --targets do-rpc --reps 3 --scenarios overlap-only,single-abort,owner-abort-seq,holder-abort,waiters-abort,all-abort,stuck-holder --out out/abort-deployed-mutexfifo2-do.json > out/abort-deployed-mutexfifo2-do.log 2>&1
echo finished > out/fix-deployed-done
