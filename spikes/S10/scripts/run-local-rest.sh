#!/bin/sh
# Local matrix, second pass (the first pass, scripts/run-local-all.sh, covered pump and mutex; this one runs the candidates, some shortened because they are negative or slow).
# A failed request costs the client timeout (--tmo), so failing candidates use short timeouts and fewer cells.
cd "$(dirname "$0")/.." || exit 1
run() { m=$1; shift; node scripts/matrix.mjs --local --mode "$m" "$@" --out "out/matrix-local-$m.json" > "out/matrix-local-$m.log" 2>&1; }
# mutexlinger was run as: run mutexlinger --bursts 50 --shapes equal,mixed --targets worker,do-rpc --throughput --tp-n 120
run ctx --bursts 50 --shapes equal,uneven,mixed --targets worker --tmo 3 --throughput --tp-n 120
mv out/matrix-local-ctx.json out/matrix-local-ctx-worker.json; mv out/matrix-local-ctx.log out/matrix-local-ctx-worker.log
run ctx --bursts 50 --shapes equal --ks 4,16 --targets do-rpc --tmo 3
run keepalive --bursts 10 --ks 4,16 --shapes equal,uneven --targets worker --tmo 3
run gate --bursts 10 --ks 2,4,16 --shapes equal --targets do-rpc,do-fetch --tmo 3
run mutexpoll --bursts 10 --ks 4,16 --shapes equal,mixed --targets worker --tmo 3
echo finished > out/matrix-local-done
