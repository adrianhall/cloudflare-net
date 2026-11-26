#!/bin/sh
# Round-2 deployed batch for cfnet-s10-mutexfifo (sequential on this Worker).
cd "$(dirname "$0")/.." || exit 1
U=$(cd out/deploy-mutexfifo && SPIKE_WORKER=cfnet-s10-mutexfifo npx spike url)
caffeinate -i node scripts/abort.mjs --url "$U" --mode mutexfifo --targets worker --reps 3 --scenarios overlap-only,single-abort,owner-abort-seq,holder-abort,waiters-abort,all-abort --out out/abort3-deployed-worker.json > out/abort3-deployed-worker.log 2>&1
caffeinate -i node scripts/abort.mjs --url "$U" --mode mutexfifo --targets do-rpc --reps 3 --scenarios overlap-only,single-abort,holder-abort,all-abort,init-abort,stuck-holder --out out/abort3-deployed-do.json > out/abort3-deployed-do.log 2>&1
caffeinate -i node scripts/abort.mjs --url "$U" --mode mutexfifo --targets worker --reps 6 --scenarios init-abort --out out/initabort3-deployed-worker.json > out/initabort3-deployed-worker.log 2>&1
caffeinate -i node scripts/stuck-deployed.mjs --url "$U" --attempts 10 --out out/stuck3-deployed-worker.json > out/stuck3-deployed-worker.log 2>&1
caffeinate -i node scripts/matrix.mjs --url "$U" --mode mutexfifo --bursts 50 --ks 4,16 --shapes equal,mixed --targets worker,do-rpc --tmo 12 --out out/matrix3-deployed.json > out/matrix3-deployed.log 2>&1
echo done > out/fix2-deployed-done
