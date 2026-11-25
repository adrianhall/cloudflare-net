#!/bin/sh
# Usage: deploy-timed.sh <logfile>   (env: SPIKE_WORKER, S5_PROFILE, S5_PUMP, S5_DO_STEP) — harness deploy with elapsed-time prefixes.
npx spike deploy 2>&1 | node scripts/ts.mjs | tee "$1"
