# S10 evidence

Small, sanitised evidence for `specs/spike-s10-result.md` (the custom domain is shown as `<domain>`; no tokens, no Access team name). `out/` (raw run output, deploy copies) is git-ignored and regenerable with the commands in `../README.md`.

| File | What it is |
|---|---|
| `matrix-<local\|deployed>-<mode>.json` / `.log` | burst matrix per mode: per cell (target × shape × K) bursts, OK bursts, requests OK, recovery probes, latency (client-side curl ms), isolate ids; `throughput` array. `matrix-local-ctx-worker.*` is the worker half of the local `ctx` run (the DO half is `matrix-local-ctx.*`). `matrix-local-mutexpoll-partial.log` is an interrupted first run (see the result doc, deviations). |
| `wedge-<local\|deployed>-<mode>.json` / `.log` | deliberate wedge attempts (client aborts, short-then-long, cold burst) with probes at +0/1/2/5 s |
| `trace-pump-k3.txt` | pump, 3 overlapping async calls: the root-cause trace (one native timer, two idle requests) |
| `trace-pump-mixed-wedge.txt` | pump, mixed burst then probes (this particular run recovered) |
| `trace-keepalive-uneven.txt` | keepalive, 20/200/400 ms: the owner's re-armed timer dies with it |
| `trace-ctx-clock-zero.txt`, `trace-ctx-lost-wakeup.txt` | `ctx` mode failures: `performance.now()` = 0 outside a request, and a lost wake-up |
| `deployed-pump-poisoned-isolates.txt` | deployed baseline after the matrix: every sampled isolate fails async calls, sync works |
| `deployed-post-matrix-health.txt` | same probes against the `mutexlinger`, `ctx` and `gate` Workers |
| `teardown-<mode>.log` | `spike teardown` output with the by-name verification (Worker, Access app, policies, custom domain) |

Counting rules: a burst is K requests issued together. Local runs start a fresh `cf dev` per cell. Deployed stateless-Worker bursts spread over isolates; a response's `arrived` field (requests of that burst that reached that isolate) identifies overlap groups, so those cells report "overlap groups" (`grp ok/in`) instead of whole bursts. Failed responses carry no isolate id, so failures that no success explains are reported as `unexplained fails` (they include requests sent to isolates that were already wedged). Durable Object cells are always one isolate.
