#!/bin/sh
# Deploys one S10 mode as its own Worker `cfnet-s10-<mode>` through the shared harness (Access app + policies first, DEC-63).
# Usage: scripts/deploy-mode.sh <mode> [trace]
# Deploys from a throwaway copy in out/deploy-<mode> so that `cf deploy` never rebuilds the .cloudflare/ directory that a local `cf dev` run is using.
cd "$(dirname "$0")/.." || exit 1
MODE=$1
D="out/deploy-$MODE"
rm -rf "$D"; mkdir -p "$D"
cp -R worker spike.json cloudflare.config.ts access.config.ts package.json "$D"/
ln -s "$PWD/node_modules" "$D/node_modules"
# fail when the stamp does not match the bytes being deployed (the stamp is what soak results cite)
node scripts/stamp.mjs --check "$D" || exit 1
# S10_OBS=1: enable Workers Logs (observability) in the deployed copy only, for the C2 telemetry (invocation events and the per-request `s10` log line)
if [ "${S10_OBS:-0}" = "1" ]; then
  python3 - "$D/cloudflare.config.ts" <<'PY'
import sys
p=sys.argv[1]
s=open(p).read()
s=s.replace("previewUrls: false,","previewUrls: false,\n    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },",1)
open(p,"w").write(s)
PY
fi
cd "$D" || exit 1
# S10_AS=<mode> deploys that mode under the worker name cfnet-s10-<name> (e.g. S10_AS=mutexfifo scripts/deploy-mode.sh fifotrace)
export SPIKE_WORKER="cfnet-s10-$MODE" S10_MODE="${S10_AS:-$MODE}" S10_TRACE="${2:-${S10_TRACE:-0}}"
npx spike deploy
