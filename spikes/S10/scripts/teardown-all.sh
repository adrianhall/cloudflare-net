#!/bin/sh
# Tears down every S10 variant named on the command line (default: all S10 modes) and verifies by name. Output goes to results/teardown-*.log.
cd "$(dirname "$0")/.." || exit 1
for m in "${@:-pump mutexpoll ctx gate}"; do
  for mode in $m; do
    SPIKE_WORKER="cfnet-s10-$mode" npx spike teardown 2>&1 | tee "results/teardown-$mode.log"
  done
done
