# S10 evidence

Small, sanitised evidence for `specs/spike-s10-result.md` (the custom domain is shown as `<domain>`; no tokens, no Access team name). `out/` (raw run output, deploy copies) is git-ignored and regenerable with the commands in `../README.md`.

| File | What it is |
|---|---|
| `matrix-<local\|deployed>-<mode>.json` / `.log` | burst matrix per mode: per cell (target × shape × K) bursts, OK bursts, requests OK, recovery probes, latency (client-side curl ms), isolate ids, FIFO check, deployed group-size histograms (`grp.sizes`, `grp.maxGroup`); `throughput` array. Where a local run was split per target, `matrix-local-<mode>.json` holds the merged data and `matrix-local-<mode>-worker.json` the worker half. `mutexfifo` = the final hardened lock; `mutexlinger` = round 1. `matrix-local-mutexpoll-partial.log` is an interrupted run. |
| `abort-<local\|deployed>-<mode>[-worker\|-do].json/.log` | overlap-only, genuine in-flight client-abort and stuck-holder scenarios with recovery probes (`scripts/abort.mjs`) |
| `stuck-deployed-worker.json` | stuck holder on the deployed stateless Worker, co-location proven by the answers |
| `zombie-local.log` | orphan-drain test: a holder whose request context vanished |
| `ab-mutexfifo*.log/.json`, `stress-fifo-final*.{log,json}` | stress of the final build: sync calls bypassing vs taking the lock (A/B, 300 mixed K=16 bursts each); the final build's 100 equal + 99 mixed bursts and the one failure |
| `scope-local-<mode>-<fetch\|delayfetch\|fetch-tp>.json/.log` | lock-scope test: async C# awaiting real I/O (`CallFetch`; a `fetch` issued from a continuation), with (`mutexfifo`) and without (`pump`) the lock; throughput |
| `xawait-local.json`, `xawait-deployed-{worker,do}.json` | pure-JS experiment: waiting on a promise created by another request (`foreign`) vs one created in the request's own context (`local`) |
| `wedge-<local\|deployed>-<mode>.json/.log` | round-1 wedge scenarios (note: in these, the "aborted" requests of the baseline had already returned 500 before the abort; see §8 of the result doc and `abort-local-pump.log` for the genuine in-flight aborts) |
| `observation-pump.json/.log` | 29-minute observation of the poisoned deployed baseline Worker (9 samples, isolate ids) |
| `trace-pump-k3.txt` | pump, 3 overlapping async calls, with the per-request state (`await` events and `awaiting` at each native timer fire) |
| `trace-keepalive-equal-ok.txt` | keepalive, 3 equal calls, a fully OK run: cross-request settle works |
| `trace-keepalive-uneven.txt`, `trace-pump-mixed-wedge.txt`, `trace-ctx-clock-zero.txt`, `trace-ctx-lost-wakeup.txt` | other root-cause traces |
| `deployed-pump-poisoned-isolates.txt`, `deployed-post-matrix-health.txt`, `deployed-fifo-lock-stats.txt` | single-sample deployed health checks; lock stats (orphans, rescues) over 6 isolates / 3574 requests |
| `stall-local.json` | live-holder test (round 2): CPU stall during the holder's `hostDelay`, then a JS timer or a real `fetch`; old orphan rule (7 / 10 re-entries) vs the live-holder-safe rule (0) |
| `do-share-local.json`, `initabort-local-*.json`, `trace-keepalive-equal-fail.txt`, `sleep-evidence.txt` | round 2: two DO instances in one isolate; init-abort (local); a traced failing equal-delay keepalive run; the `pmset` evidence that the final-build K=16 "hang" was a machine sleep |
| `stress2-{mixed,equal}.*` | round-2 stress of the final build: 400 mixed + 200 equal K=16 bursts, 0 failures |
| `*3-deployed*`, `abort3-*`, `initabort3-*`, `stuck3-*` | round-2 deployed runs with the live-holder-safe rule: abort scenarios (Worker and DO), init-abort, stuck-holder, regression matrix |
| `soak-{local,deployed}-{mixed,equal}.json/.log`, `soakp-*`, `soakq-deployed-equal.*` | round-3 C1 soaks (K=16; pre-fix build, patched build, unique-id deployed equal run): bursts, group-size histogram, lock counters per run, hold times, failures, pmset window |
| `c1-pmset-and-interruption-evidence.txt` | no sleep/wake in the run windows, and the evidence for the external `pkill` of workerd that interrupted the local equal soak at burst 968 (excluded) |
| `c2-{a-nr-recycle0,b-forced-recycle,c-full-path}.json`, `c2-b-first-run-contaminated.json`, `c2-summary.{json,txt}` | round-3 C2 controls (probe lists reduced to failures), classified; `c2-telemetry-*.json`: Workers Logs events of the failed requests (outcome, message, isolate from the log line) |
| `stuck5-*`, `stuck6-*`, `stuck7-diag-no-fallback.json`, `stuck8-*`, `stuck9-fix-final-run{1,2,3}.json` | stuck-holder runs of round 3: telemetry run, incident sweeps (flight recorder: `m-sched-error`), diagnosis without fallback, fallback without heartbeat rescue, final build (3 runs x 30 attempts) |
| `cold-check.json`, `xawait-hot-local.json` | cold-start probe after recycles (no cold isolate seen); hot-loop `xawait` (workerd #8228 check) |
| `final-{local,deployed}-{mixed,equal}.*`, `final-deployed-{abort,stuck,k64}.*` | review-fix soaks on the hardened build 405eadbd5e1bb7fa: lock end state, `schedulerFallback`, `keepaliveBalance`, build match, group sizes, hold times |
| `c2h-stuck-run{1,2,3}.json`, `c2h-{b,c}.json`, `c2h-telemetry.json`, `c2h-history*.json` | C2 re-run on the hardened build with Workers Logs; every failure attributed by isolate id (36 of 42), classification by isolate history |
| `fallback-test-local.json`, `stall-local-final.json` | fallback unit test (refusals, ExitStatus, rethrow, keepalive balance); stall test on the final build |
| `teardown-c2h-r6.log`, `teardown-soak-r6.log`, `teardown-{c2b,c2c,c2fix2}-r6-verify-only.log` | teardown of the review-fix Workers and by-name verification that no other round-3 Worker exists |
| `fifo-v1-intermediate/` | the first hardened build (lock released from the promise callback): its failing deployed abort runs, the abort diagnostics with the isolate's lock state, the contaminated concurrent run, its local matrix and stress. Superseded; kept as evidence for §4.7 and §5.5. |
| `teardown-<name>.log`, `-r2.log` ... `-r5.log` | `spike teardown` output with the by-name verification (rounds 1, 2 and 3) |

Counting rules: a burst is K requests issued together. Local runs start a fresh `cf dev` per cell. Deployed stateless-Worker bursts spread over isolates; a response's `arrived` field (requests of that burst that reached that isolate) identifies overlap groups, so those cells report "overlap groups" instead of whole bursts. Failed responses carry no isolate id, so failures that no success explains are reported as `unexplained fails`. Durable Object cells are always one isolate.
