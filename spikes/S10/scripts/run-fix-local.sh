#!/bin/sh
# Review fix round 1, local batch (sequential: one build directory). Outputs go to out/ (summarised into results/ afterwards).
cd "$(dirname "$0")/.." || exit 1
M="node scripts/matrix.mjs --local --tmo 8"
$M --mode mutexfifo --bursts 50 --shapes equal,mixed,uneven --targets worker --throughput --tp-n 120 --out out/matrix-local-mutexfifo-worker.json > out/matrix-local-mutexfifo-worker.log 2>&1
$M --mode mutexfifo --bursts 50 --shapes equal,mixed --targets do-rpc --throughput --tp-n 120 --out out/matrix-local-mutexfifo-do.json > out/matrix-local-mutexfifo-do.log 2>&1
A="node scripts/abort.mjs --local --reps 2"
$A --mode pump --targets worker --out out/abort-local-pump.json > out/abort-local-pump.log 2>&1
$A --mode mutexfifo --targets worker,do-rpc --scenarios overlap-only,single-abort,owner-abort-seq,holder-abort,waiters-abort,all-abort,stuck-holder --out out/abort-local-mutexfifo.json > out/abort-local-mutexfifo.log 2>&1
# lock scope: async C# that awaits real I/O, without the lock (pump) and with it (mutexfifo)
for mode in pump mutexfifo; do
  $M --mode $mode --ks 4,8 --bursts 20 --shapes equal --targets worker,do-rpc --route fetch --early 5 --out out/scope-local-$mode-fetch.json > out/scope-local-$mode-fetch.log 2>&1
  $M --mode $mode --ks 4,8 --bursts 20 --shapes equal --targets worker,do-rpc --pre "/config?io=fetch" --early 5 --out out/scope-local-$mode-delayfetch.json > out/scope-local-$mode-delayfetch.log 2>&1
  $M --mode $mode --ks 2 --bursts 1 --shapes equal --targets worker,do-rpc --route fetch --throughput --tp-n 60 --out out/scope-local-$mode-fetch-tp.json > out/scope-local-$mode-fetch-tp.log 2>&1
done
echo finished > out/fix-local-done
