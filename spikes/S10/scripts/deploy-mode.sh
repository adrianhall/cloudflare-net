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
cd "$D" || exit 1
# S10_AS=<mode> deploys that mode under the worker name cfnet-s10-<name> (e.g. S10_AS=mutexfifo scripts/deploy-mode.sh fifotrace)
export SPIKE_WORKER="cfnet-s10-$MODE" S10_MODE="${S10_AS:-$MODE}" S10_TRACE="${2:-${S10_TRACE:-0}}"
npx spike deploy
