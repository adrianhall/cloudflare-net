#!/bin/sh
# Publishes every S8 link-flag variant (no staging). Run from spikes/S8. Sizes are in MiB (EmccInitialHeapSize / EmccMaximumHeapSize).
set -e
b() { node scripts/build.mjs --publish-only "$@" > "out/build-$2.log" 2>&1 && echo "built $2" || { echo "FAILED $2"; tail -5 "out/build-$2.log"; }; }
mkdir -p out
b --variant init16 --init 16
b --variant init64 --init 64
b --variant init128 --init 128
b --variant max64 --max 64
b --variant max96 --max 96
b --variant max112 --max 112
b --variant icu --icu
b --variant icu-init16 --icu --init 16
b --variant icu-max64 --icu --max 64
b --variant bootgc --bootgc "nursery-size=1m,soft-heap-limit=48m"
