#!/bin/sh
# The first manual observation, verbatim (shell + curl), repeated: fresh `cf dev --test-scheduled`, /hello, 3 parallel /async?ms=300, 3 sequential /async?ms=20.
# Usage: scripts/wedge-manual.sh [repeats=3] [pump=on]     (local only; uses port 8799)
# kill only what listens on our port (pkill by name would also kill other agents' dev servers)
stop() { for p in $(lsof -ti tcp:8799 -sTCP:LISTEN); do kill "$p" 2>/dev/null; done; }
n=${1:-3}; pump=${2:-on}; B=http://localhost:8799
r=1
while [ "$r" -le "$n" ]; do
  stop; sleep 2
  rm -rf .cloudflare/state
  (S5_PUMP=$pump npx cf dev -- --port 8799 --test-scheduled > out/dev-manual.log 2>&1 &)
  sleep 20
  echo "== run $r (pump=$pump)"
  curl -s $B/hello >/dev/null
  for i in 1 2 3; do curl -s -m 15 "$B/async?ms=300" -o /dev/null -w "burst$i %{http_code} %{time_total}s\n" & done
  wait
  scripts/seq.sh $B "/async?ms=20" 3 | cut -c1-110
  r=$((r+1))
done
stop
