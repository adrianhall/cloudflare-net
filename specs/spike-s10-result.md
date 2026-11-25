# Spike S10 result: concurrent async .NET invocations on one isolate

Spec: new spike (not yet in `02-specification.md` §12; see "Proposed spec changes"). Code: `spikes/S10/` (kept). Evidence: `spikes/S10/results/` (its README lists every file and how it was produced). Follows S5 §6 (the K−1-of-K failure) and S1 §4a (DEC-65).

## The three headings

- **What the spike builds:** a variant of the S1 host shim in `spikes/S10/worker/host.mjs` with seven selectable modes (the baseline plus candidate host-level fixes), a Worker `fetch` entry and a Durable Object (`Host`, RPC and `fetch`) that call the same S1 C# (`Interop.GreetAsync` = `Task.Delay` + a JS promise, `Hello.Greet` = sync), and a concurrency harness (`scripts/`: burst matrix, deliberate-wedge scenarios, root-cause traces, throughput). It ran under `cf dev` and deployed (five `cfnet-s10-*` Workers, torn down).
- **What the spike shows:** why concurrent async C# invocations fail on one isolate (§4), which host-level fix makes them correct (§5, §10), what each fix costs in latency, throughput and size (§6), whether the fix is the same for Workers and Durable Objects (§7: it is not), and what the "permanent wedge" is (§8).
- **Why it is needed:** Workers send concurrent requests to one isolate and DOs interleave requests at awaits. S5 found that with K concurrent async requests exactly one succeeds. That makes the runtime incorrect under ordinary load, so it is architecture-level and could only be settled by reproducing and measuring it.

## 1. Summary

**S10 complete. All `cfnet-s10*` resources are torn down and verified gone by name (§12).**

- **Root cause (proved by trace, §4).** Mono multiplexes every managed timer over **one** native timer, which is armed by the *first* overlapping request. The second and later requests make no `setTimeout` of their own, so their request contexts hold **no pending work while they await a managed task**. workerd cancels such a request ("Worker's code had hung") after 4–8 ms. It is not a cross-request promise problem: a continuation that runs in another live request's context and settles a promise created by a different live request works (many `cross: true` fires in the traces). It is **idle-context hung detection**, plus Mono's single-slot timer and background-job state living in whichever request armed it.
- **Fix that works: a host-level per-isolate mutex with in-request polling and an idle-aware pump (`mutexlinger`).** Local: 400/400 stateless bursts and 3000/3000 requests correct (K = 2, 4, 8, 16; equal and mixed sync/async); every deliberate wedge scenario recovers. Deployed: 631 overlap groups (2513 requests that provably shared an isolate, up to 16 per isolate) with **0 failures**, plus 160 whole bursts on one isolate; the Durable Object cells 800/800 per cell. The cost is serialization: one async managed call in flight per isolate, so latency grows linearly with K (p50 about K × the call time) and async throughput per isolate is 1 / (managed wait time). Sync calls do not take the lock and are unaffected.
- **Two simpler variants fail, for reasons that matter.** A mutex that wakes waiters by resolving their promise (`mutex`) fails exactly like the baseline: the waiter's own context is idle, so it is cancelled before its wake-up. A mutex that polls in the waiter's own context (`mutexpoll`) passes locally but **hangs deployed**: the DEC-65 pump lingers one macrotask, which is not always enough for Mono's chain of background jobs, so a stranded "background job already scheduled" flag wedges the isolate. Replacing the pump by a linger that lasts until Mono has no pending background job (`mutexlinger`) fixes it.
- **Durable Objects need no fix.** With the unchanged DEC-65 pump, **1200 bursts × K = 2–16** (RPC and `fetch`, equal/uneven/mixed delays) local and **1200** deployed ran with **0 failures**, 12/12 local and 36/36 deployed deliberate-wedge scenarios recovered (client aborts, cold concurrent burst). Why DOs are exempt is not proven (§7); relying on it is a platform-behaviour dependency. `blockConcurrencyWhile` around the call, the obvious DO-level "fix", **breaks** (§7).
- **The "permanent wedge" is real, reproduced deliberately and deployed.** Locally, a client disconnect of the non-first overlapping requests wedged the isolate 2/2 times (sync works, every async call fails for the 5 s probed; "short call then long call" and "cold concurrent burst" also wedged or degraded it). Deployed, after the burst matrix **every isolate I sampled of the baseline Worker failed every async call (HTTP 500, `error code: 1101`) while sync calls worked**, for as long as I probed (≥ 20 min). The best-supported mechanism is a stranded Mono background-job flag (§8); it is indirectly, not directly, proved.
- **Per-request loop driving (`ctx`, candidate 2) is not shippable.** It works most of the time (local 98.1 % of requests, deployed 98.5 % of overlapping requests) and is self-healing, but has an unexplained residual lost wake-up (2–25 % of requests in the K = 16 equal cells), and needs about 190 lines that depend on `dotnet.runtime.js` internals.

**Recommendation (§10):** ship `mutexlinger` in the generated host for every stateless entry kind; do not add the mutex to Durable Object classes (keep the DEC-65 pump there); record the serialization cost as a documented limitation.

## 2. Environment

| Item | Value |
|---|---|
| `cf` / Wrangler / workerd | 1.0.0-rc.5 / 4.168.0 / workerd 1.20261123.1 (local); deployed on the test account |
| .NET payload | S1 Release publish output (snapshot in `spikes/S10/out/s1-publish`), staged by **S1's `stage.mjs` run with cwd=S10** (not copied, not edited). No managed code of its own. |
| Compat | `2026-11-17`, `no_nodejs_compat`, `no_nodejs_compat_v2` |
| Host | macOS arm64, Node 26.13.1; deploys and clients from one laptop. Local and deployed runs overlapped in time, so absolute local latencies carry some CPU noise; comparisons inside one table are fair, across tables are not. |
| Install | `S10` is not in the `spikes/package.json` workspaces list (not mine to edit). `spikes/S10/node_modules` is the same hand-made, git-ignored symlink set as S5 (recipe in `spikes/S10/README.md`). Reported to the orchestrator. |
| Client | one `curl` process per request (a real connection each, a real disconnect on abort); deployed requests carry the Access service token via `curl -H @file` |
| Isolate identity | module-scope id in every response; per-burst `arrived` counter (requests of one burst that reached that isolate, counted on arrival) |

## 3. What was built (`spikes/S10/`)

- `worker/host.mjs` (about 330 lines): lazy runtime (as S1/S5), isolate id and counters, the trace facility, and the **mode switch** `MODE` (text binding, `S10_MODE` at deploy):
  - `pump` baseline (DEC-65 only);
  - `mutex`, `mutexpoll`, `mutexlinger` (candidate 1 in three variants, §5);
  - `keepalive`, `ctx` (candidate 2 in two variants);
  - `gate` (DO: `blockConcurrencyWhile`).
  All hook into **`Module.safeSetTimeout`** (the Emscripten hook that `dotnet.runtime.js` calls for both of Mono's scheduling paths) and the global `clearTimeout`, installed from the host after `create()`. This replaces the "assertion-guarded patch (DEC-64 style)" of the brief by a run-time hook with the same property: every assumption is asserted (`Module.safeSetTimeout` exists, keepalive hooks exist, the callback is the named `mono_wasm_schedule_timer_tick` or a zero-delay background job, `performance.now` can be wrapped) and a mismatch throws. No staged runtime file is edited, so no new `CFW2011` patch is needed.
- `worker/index.mjs`: routes `/async?ms=`, `/sync`, `/js`, `/info`, `/trace`; `/do/<name>/<route>?via=rpc|fetch` into the `Host` DO (one name = one isolate). `cloudflare.config.ts` sets compat, the `HOST` binding and the DO export.
- `scripts/`: `matrix.mjs` (bursts), `wedge.mjs` (deliberate wedge scenarios), `rootcause.mjs`, `probe.mjs`, `summarize.mjs`, `devserver.mjs`, `client.mjs`, and the batch/deploy/teardown shell scripts. `README.md` in the spike lists the commands.

## 4. Root cause, with evidence

**Setup of the failure (all local, pump on, S5's finding reproduced).** K overlapping async calls: one succeeds, K−1 get HTTP 500 "Worker's code had hung and would never generate a response" after 4–8 ms; follow-ups usually work. Matrix, fresh isolate per cell, 5 bursts per cell (stopped early): equal K = 2/4/8/16 → requests OK 5/10, 5/20, 2/40, 1/80; uneven → 2/10, 1/20, 1/40, 1/80; mixed K=2 (one async + one sync) 100/100 OK, K ≥ 4 fail (`results/matrix-local-pump.log`).

**Evidence 1: only one native timer exists (`results/trace-pump-k3.txt`).** Three overlapping `Task.Delay(200)` calls (w2, w3, w4):

```
call w2; sched timer 200 ms by w2          <- the only native timer, armed in w2's context
call w3; call w4                           <- no sched: Mono's managed timer queue already has a due-earlier-or-equal timer
(+5 ms) w3 and w4: 500 "hung"              <- their contexts have nothing pending
(+200 ms) fire timer owner=w2 runs=w2; bg callbacks; settle w2 ok
```

Mono's `mono_wasm_schedule_timer` is only called when the earliest managed due time changes, so the first request's context owns the single native timer for everyone.

**Evidence 2: the hypothesis "cross-request promise resolution is forbidden" is refuted.**
- `keepalive` mode keeps every in-flight request's context busy with a poll timer but leaves Mono alone. Equal delays then work (the owner's tick settles the other requests' promises: cross-request settling works), so the K−1 failure is the idle-context cancellation, not the settle rule.
- In `ctx` mode (every in-flight request drives Mono's slots) the traces show hundreds of `fire … cross: true` events (a callback armed by one request run in another request's context), and the requests settle correctly.
- `mutex` (the waiter is woken by another request resolving its promise) fails like the baseline, in 4–8 ms, long before the holder finishes: the waiter's context is idle (hung detection), not "cannot settle".

**Evidence 3: the single timer slot dies with its owner's context (`results/trace-keepalive-uneven.txt`).** `keepalive`, delays 20/200/400 ms: w2 (20 ms) fires its timer, Mono re-arms the one native timer for the next due task **inside w2's context** (`sched timer 181 ms by w2`); w2 returns, workerd cancels the pending timeout, and w3/w4 hang until the client gives up. Matrix: keepalive 1/25 bursts OK (uneven 0/10).

**Evidence 4: managed code also runs outside any request context.** Trace events `sched bg … by "-"` are Mono background jobs scheduled from promise continuations that are not in any request I can name; in the very first `ctx` version `performance.now()` returned **0** there (`results/trace-ctx-clock-zero.txt`, event 47 `t=0`), which breaks Mono's managed timer arithmetic. A host-installed monotonic clock removed the zeros. For the baseline this is the ingredient of the permanent wedge (§8).

**Refuted or not supported:** (a) "`clearTimeout` by request B cancels request A's timer": no `clear` event appears in any baseline or keepalive trace; Mono clears only when it replaces a timer. (b) "cross-request promise settle is the failure": refuted above. (c) A lost-wake-up mechanism in `ctx` (§5) is observed, not explained.

## 5. Candidates and matrix

Counting: one burst = K requests issued together; "OK burst" = all K returned 200; the table gives OK bursts / counted bursts (requests OK / total). Local = fresh `cf dev` per cell; `*` = the cell was stopped after 5 bursts with none OK (a dead isolate only adds timeouts). Deployed stateless cells are not whole bursts: requests of a burst fan out over isolates (§9), so the table gives **overlap groups** (requests of one burst that provably reached the same isolate, `arrived ≥ 2`): requests OK / requests in groups.

| Mode | What it does | Source added |
|---|---|---|
| `pump` | baseline, DEC-65 only | 0 |
| `mutex` | candidate 1: one async managed call per isolate, waiters woken by resolving a promise | 26 lines (≈0.9 KB) |
| `mutexpoll` | as `mutex`, waiters poll `setTimeout(1)` in their own request | same |
| `mutexlinger` | `mutexpoll` + idle-aware pump: after the handler, linger (one macrotask at a time, ≤ 200) until Mono has no pending background job | +7 lines for the linger, +≈30 lines for the schedule tracking it needs; ≈65 lines, ≈2.2 KB source total |
| `keepalive` | candidate 2a: per-request poll timer, Mono untouched | 15 lines |
| `ctx` | candidate 2b: Mono's timer and background slots re-implemented (never a real timer owned by a request), driven from a poll loop in every in-flight request; JS timers requested by managed code go to a shared list; monotonic clock | ≈190 lines, ≈6.5 KB source |
| `gate` | DO only: `ctx.blockConcurrencyWhile` around the call | 3 lines |

The Wrangler bundle is 3.1 MiB (3171 KiB upload, 1138 KiB gzip) in every mode; the fixes are below 7 KB of source and not measurable against it.

### 5.1 Correctness, Worker `fetch`, local (requests OK / total; bursts OK in brackets)

| Mode | equal K=2 / 4 / 8 / 16 | uneven K=2 / 4 / 8 / 16 | mixed K=2 / 4 / 8 / 16 | All cells |
|---|---|---|---|---|
| `pump` | 5/10, 5/20, 2/40, 1/80 (0 OK) | 2/10, 1/20, 1/40, 1/80 (0 OK) | 100/100 (50/50), 11/20, 21/40, 41/80 (0 OK) | 191/540 requests |
| `mutex` | 1/10, 1/20, 1/40, 1/80 (0 OK) | 1/10, 1/20, 1/40, 1/80 (0 OK) | 100/100 (50/50), 11/20, 21/40, 41/80 | 181/540 |
| `mutexpoll` | K=4, 16: 40/40, 160/160 (10/10 each) | not run | K=4, 16: 40/40, 160/160 | 400/400 |
| **`mutexlinger`** | **100/100, 200/200, 400/400, 800/800 (50/50 each)** | not run (see §13) | **same, 50/50 each** | **3000/3000 requests, 400/400 bursts** |
| `keepalive` | K=4: 6/40 (1/10 OK), K=16: 7/80 | K=4: 1/20, K=16: 1/80 (0 OK) | not run | 15/220 |
| `ctx` | 100/100 (50/50), 197/200 (49/50), 381/400 (45/50), K=16 61/80 (0/5\*) | 100/100, 200/200, 400/400, 798/800 (48/50) | 100/100, 197/200 (47/50), 396/400 (47/50), 780/800 (37/50) | 7420/7560 requests (98.1 %), 1046/1110 bursts |

`results/matrix-local-*.log`, `.json`.

### 5.2 Correctness, deployed

| Mode | Stateless Worker | DO RPC (12 cells × 50 bursts) | DO `fetch` |
|---|---|---|---|
| `pump` | 217 overlap groups: 416/679 requests OK; **3333 failures that no success explains** (requests sent to wedged isolates); recovery probe passed in 23/600 bursts | 600/600 bursts, 4500/4500 requests | 600/600, 4500/4500 |
| `mutexpoll` | 1 cell run (K=2 equal): 0 overlap groups proved, 64 unexplained failures, probes recovered 22/50; 12 s hangs; run aborted | not run | not run |
| **`mutexlinger`** | **631 overlap groups, 2513/2513 requests OK; 160 whole bursts on one isolate (722/722); recovery 400/400** | 400/400 bursts, 3000/3000 (equal and mixed) | 400/400, 3000/3000 |
| `ctx` | 867 overlap groups: 2675/2717 requests OK (98.5 %), 16 unexplained failures | 599/600 bursts, 4499/4500 | 600/600, 4500/4500 |
| `gate` | = `pump` for a stateless Worker (poisoned, §8) | 0/30 bursts, 4/220 requests | 0/30, 0/220 (10 bursts × 3 K) |

`results/matrix-deployed-*.json/.log`, `results/deployed-*.txt`. Where a group has `arrived = m`, all m requests were on one isolate; the baseline's groups show the S5 pattern (one of m succeeds) when the isolate was fresh and total failure once the isolate was poisoned.

### 5.3 Latency (client-side `curl` ms, p50/p95, equal shape, 100 ms managed delay, K = 2 / 4 / 8 / 16)

| Env / target | `pump` | `mutexlinger` | `ctx` |
|---|---|---|---|
| local Worker | only the surviving request is measured (≈ 110) | 159/216, 266/427, 478/844, 935/1672 | 113/118, 114/120, 110/119, 109/112 |
| local DO RPC | 113/117, 114/118, 115/118, 114/119 | 162/220, 267/432, 477/852, 912/1701 | K=4: 109/110, K=16: 106/110 |
| deployed Worker | wedged | 284/318, 395/519, 587/921 (K=16 never on one isolate) | 212/232 (K=2) |
| deployed DO RPC | 220/236, 217/237, 220/238, 222/243 | 311/358, 417/530, 613/945, 1049/1747 | 223/251, 223/253, 223/246, 225/297 |
| deployed DO `fetch` | 242/339, 216/242, 232/258, 233/259 | 298/324, 408/527, 623/944, 1049/1755 | 240/310, 226/309, 224/252, 226/250 |

The mutex adds about (K − 1) × (call time + ≈ 5 ms) at the median for the last waiter; with a 100 ms call, K = 16 costs about 0.9 s p50 and 1.7 s p95. Deployed baselines include ≈ 110 ms of network.

### 5.4 Throughput (closed loop, async calls with a 50 ms managed delay; req/s; failures in brackets)

| Env / target | Mode | C=1 | C=4 | C=16 | sync, C=16 |
|---|---|---|---|---|---|
| local DO RPC | `pump` | 12.0 | 56.2 | 221 | 298 |
| local DO RPC | `mutexlinger` | 12.5 | 17.7 | 16.9 | 297 |
| local Worker | `mutexlinger` | 13.3 | 18.1 | 18.1 | 298 |
| local Worker | `pump` | 12.1 | 1.9 (159 fail) | 2.2 (159 fail) | 302 |
| local Worker | `ctx` | 11.3 | 32.1 (2 fail) | 33.9 (4 fail) | 315 |
| deployed Worker | `mutexlinger` | 4.8 | 23.0 | 52.6 | 125 |
| deployed Worker | `pump` | 0 (poisoned) | 0 | 0 | 130 |
| deployed Worker | `ctx` | 5.1 | 22.6 | 18.6 (1 fail) | 125 |
| deployed DO RPC | `pump` | 5.1 | 20.2 | 67.9 | 118 |
| deployed DO RPC | `mutexlinger` | 5.0 | 14.0 | 18.3 (2 fail) | 113 |
| deployed DO RPC | `ctx` | 4.8 | 20.6 | 76.0 | 117 |

C=1 is bounded by curl process start-up (about 12 req/s locally). The serialized ceiling is 1 / (50 ms + ≈ 5 ms) ≈ 18 req/s per isolate, as measured; unserialized DO throughput scales with C until the client saturates. **Sync calls are unaffected by the mutex** (≈ 300 req/s local in every mode). A deployed Worker spreads concurrent requests over isolates, so the mutex ceiling applies per isolate, not per Worker (52.6 req/s at C = 16, p50 182 ms). The 2 failures in the deployed DO `mutexlinger` C = 16 run were not captured (see §13).

## 6. Size and complexity

See the table in §5. `mutexlinger` is the smallest fix that works: a 26-line lock, a 7-line linger and the schedule tracking (the same `Module.safeSetTimeout` hook all modes install). It depends on exactly one runtime internal (the `Module.safeSetTimeout` hook and the name `mono_wasm_schedule_timer_tick` to tell the two scheduling paths apart), asserted at start-up. `ctx` depends on more of the runtime's behaviour (timer and background-job slot semantics, keepalive counters) and is the only mode that fails with unexplained lost wake-ups.

## 7. Durable Object findings

- **Interleaving at await points does trigger the Mono scheduling pattern, but it does not fail.** `pump` (DEC-65 only) in a DO, RPC and `fetch`, K = 2/4/8/16, equal/uneven/mixed delays, 50 bursts per cell: **600/600 bursts, 4500/4500 requests per target, local, and 600/600 per target deployed** (`results/matrix-*-pump.log`). Cold concurrent bursts (first requests of a fresh DO, runtime not started) and client aborts at 50/100 ms: 36/36 deployed scenarios recover per mode (108/108 over `pump`, `ctx` and `mutexlinger`); locally 12/12 DO scenarios recover under `pump`.
- **Input/output gates do not serialize these calls** (gates only close around storage), so there is nothing to confirm there; the interleaving is real (`inFlightMax` reached K in the responses).
- **Why DOs are exempt is not proven.** The matching observation is that a DO event is not cancelled when it has no pending work of its own (the caller holds the RPC/`fetch` open), and a timer created from a continuation in another event is not cancelled when that event ends. Both are workerd behaviours I did not find documented; treat them as platform behaviour that could change, and keep the WT-ASYNC-PAR test on DOs in CI.
- **Local `cf dev` runs the Worker and its DOs in one isolate.** A wedged stateless Worker therefore wedged the DO cells that followed it (my first local runs showed failing DO cells for that reason; they were discarded and rerun with a fresh `cf dev` per cell). Deployed, DO name = its own isolate and was not affected.
- **`blockConcurrencyWhile` around each managed call (`gate`) is a negative result.** One call works; every concurrent call hangs, and the DO later reports `A call to blockConcurrencyWhile() in a Durable Object waited for too long` (local 3/110 requests OK, deployed 4/220). Cause not investigated; do not use it.
- **The same fix is therefore not needed for Workers and DOs.** `mutexlinger` is also correct in a DO (3000/3000 deployed, 400/400 bursts) but there it only costs throughput (DO async C = 16: 221 req/s `pump` vs 17 req/s `mutexlinger` locally; 68 vs 18 deployed).

## 8. The "permanent wedge"

**Deliberately reproduced locally (pump, fresh isolate per run, `results/wedge-local-pump.log`):**

| Scenario | Result (2 runs each) |
|---|---|
| all clients abort at 100 ms | recovers |
| first request aborted at 50 ms, others wait | degraded: sync works, async calls fail |
| **the non-first requests abort at 50 ms, first completes** | **WEDGED 2/2**: sync 200, every async 500 for the 5 s probed |
| short call (10 ms) ends while two long calls (600 ms) run | degraded 2/2 |
| cold concurrent burst (runtime not started) | WEDGED 1/2, recovers 1/2 |
| overlapping burst then a client abort | recovers |

The pattern is always "sync calls work, every async call fails". The same pattern, **permanently**, appears deployed: after the burst matrix every isolate I sampled for `cfnet-s10-pump` (3 samples in `results/deployed-pump-poisoned-isolates.txt`, one of which had served ≈ 2000 requests) failed every async call with `error code: 1101`, probed over ≥ 20 minutes, while the `mutexlinger` and `ctx` Workers in the same account answered normally (`results/deployed-post-matrix-health.txt`). This explains the unexplained wedge seen in S5's early manual runs (they were this, not a tool artefact).

**Mechanism (best-supported hypothesis, not directly traced):** Mono guards its background job with a flag in the runtime (`Sa||(Sa=safeSetTimeout(xa,0))`) and its timer with a handle (`va`); both are cleared only when the timeout runs. If the context that owns the pending timeout ends first (a client abort, a short request ending, or the one-macrotask pump being too short for a chain of background jobs), the flag stays set, nothing re-arms it, and every later async continuation hangs for the isolate's life. Evidence: (1) the trace events `sched bg by "-"` show background jobs being armed from contexts that end; (2) `mutexpoll` (same lock, one-macrotask pump) hangs deployed and `mutexlinger` (same lock, linger until Mono has no pending background job) is 100 % correct there; (3) the sync-works/async-fails signature. I did not capture a baseline trace of a wedged isolate (the traced pump run in `results/trace-pump-mixed-wedge.txt` recovered), so (2) is the strongest evidence.

**Every fix was tried against the same scenarios.** `mutexlinger` recovered in 12/12 local runs (stateless Worker) and 36/36 deployed DO scenarios; `ctx` recovered 12/12 locally and 36/36 deployed (DO); the DO baseline recovered 12/12 local and 36/36 deployed. (Local `pump` on the stateless Worker: 5 of 12 runs recovered; the rest wedged or degraded, table above.)

## 9. Isolate behaviour on deployed Workers

Concurrent requests to one stateless deployed Worker mostly spread over isolates (K = 4 equal: 3 to 4 isolates per cell; fan-out up to 10 isolates over a cell), but they **do co-locate**: 217 + 631 + 867 overlap groups were observed across three Workers, with up to 16 requests of one burst on one isolate and 160 whole bursts wholly on one (once the Worker was warm and bursts were queued behind a mutex, K = 4 and 8 went to a single isolate every time). A single isolate served ≈ 2000 requests. This is evidence against reading DEC-41's "isolates are not shared" as "one request at a time": stateless isolates are shared by concurrent requests, so the failure applies to normal load, not to a corner case. A DO name is the reliable single-isolate unit; the stateless Worker cannot be pinned, so the deliberate wedge scenarios on deployed targets were run against DOs only.

## 10. Recommendation

1. **Stateless entry kinds (`fetch`, and the same code for `queue`, `scheduled`; Workflow steps and `alarm` to be tested): ship `mutexlinger` in the generated host.** One async managed call in flight per isolate, waiters poll with `setTimeout(1)` in their own request (a waiter woken by another request is cancelled first, §4), and the post-handler linger lasts until Mono has no pending background job instead of one macrotask. Sync calls bypass the lock. This replaces the DEC-65 pump for these entry kinds.
2. **Durable Object classes: no mutex; keep the DEC-65 pump.** Measured 100 % correct with 2400 bursts (1200 local, 1200 deployed) and 48 wedge scenarios (12 local, 36 deployed). Make it a CI test (WT-ASYNC-PAR) because it rests on platform behaviour I could not explain. Using the same code in a DO is also correct and merely slower; if the SDK prefers one code path it can ship the lock everywhere, at the cost shown in §5.4.
3. **Do not ship `ctx`, `keepalive`, `mutex` (promise hand-off), `gate`.** All measured as failing or incomplete.
4. **Document the limitation:** a stateless isolate runs one async managed call at a time; throughput per isolate is 1 / (managed wait time); the platform's isolate fan-out provides parallelism (deployed C = 16 reached 52 req/s over several isolates at 50 ms per call).
5. **Different for Workers and DOs: yes** (lock on Workers, none on DOs).

## 11. Effect on DECs and risks

- **DEC-65 (timer pump):** not sufficient. Overlapping async calls on a stateless isolate fail (K−1 of K) and can poison the isolate permanently; the pump's one-macrotask linger is itself unsafe under overlap (`mutexpoll` hangs deployed). Amend as proposed 1 and 2. "Untested: concurrent requests on one isolate" is resolved. The pump remains correct and sufficient for DOs (measured).
- **DEC-15 (Lazy startup):** the runtime start is not the problem (cold concurrent bursts work under `mutexlinger` and in DOs). The rationale "the memoised promise cannot cross requests" is too strong: a promise created by a live request is settled correctly from another live request (§4 evidence 2); the S1 failure was a promise created by a request that had *ended*. Clarify the wording; the decision is unchanged.
- **DEC-41 (isolate assumption):** the "assume DO instances do not share an isolate" half is consistent (each DO name was one isolate, 1200 bursts). The stateless half needs the correction in §9: concurrent stateless requests do share isolates, so cold start is not the only per-isolate cost: concurrency control is a per-isolate correctness requirement.
- **TR-18:** partly closed and re-scoped: concurrency on one isolate is **confirmed failing for stateless entry kinds** and **not reproduced for DOs**; mitigation = proposed 1.
- **New risks:** serialization cost (throughput per isolate = 1/wait time), poisoned isolates under the baseline (permanent until recycle), reliance on workerd's DO behaviour.

## 12. Resources and teardown

Created: Workers `cfnet-s10-pump`, `-mutexpoll`, `-mutexlinger`, `-ctx`, `-gate` (each with the `Host` Durable Object class and its SQLite-backed storage), their custom domains `cfnet-s10-<mode>.<domain>`, Access apps `cfnet-s10-<mode>` and policies `cfnet-s10-<mode>-service` / `-admin`. Torn down with `npx spike teardown` per variant; each ended with a by-name verification (Worker, Access app, both policies, custom domain: gone; shared service token `cfnet-spikes` kept by design). Logs: `spikes/S10/results/teardown-{pump,mutexpoll,mutexlinger,ctx,gate}.log`. No Queue, Workflow or other binding was created.

## 13. Deviations and open issues

**Deviations (planned → actual, reason):**
- "Patch `setTimeout` in the Emscripten/Mono glue as an assertion-guarded patch in `spikes/S10`" → a **run-time hook on `Module.safeSetTimeout` + global `clearTimeout`** installed by the host after `create()`, with start-up assertions. Same safety property, no staged file edited, nothing to re-apply on a runtime upgrade except the assertions.
- Candidate set grew by `keepalive` (to separate "idle context" from "cross-request settle"), `mutexlinger` (found after `mutexpoll` hung deployed) and `gate`; `mutex-all` (sync calls also locked) was coded but never measured (sync is unaffected, so there was no reason to).
- **Matrix scope reduced** for time: failing cells stop after 5 bursts with none OK; `ctx` local ran worker (all shapes) and DO RPC (equal, K = 4/16); `mutexlinger` local ran equal+mixed on Worker and DO RPC, deployed equal+mixed on all three targets (uneven omitted: the delay shape has no effect on a serialized mode); `mutexpoll` local K = 4/16 only, deployed one cell; `keepalive` local K = 4/16 Worker; `gate` K = 2/4/16, 10 bursts, equal. ≥ 50 bursts hold for `pump`, `mutex` (DO cells), `mutexlinger`, `ctx` where reported with 50.
- Local cells use a **fresh `cf dev` per cell** (not planned): the first local pass reused one dev server and a wedged stateless Worker corrupted the DO cells that followed (§7). That pass was discarded.
- An early local run of `mutexpoll` (`results/matrix-local-mutexpoll-partial.log`) was interrupted for time; kept for the record.
- Deployed Workers were deployed from throwaway copies under `out/deploy-<mode>/` so `cf deploy` would not rebuild the `.cloudflare/` directory used by a concurrent local `cf dev`. Deployed batches ran concurrently with local batches (CPU noise).
- The stateless deployed wedge scenarios (client aborts) could not be pinned to one isolate and were run on DOs only; the stateless wedge was observed through the matrix (poisoned isolates).

**Open issues:**
1. **`ctx` lost wake-up is unexplained** (2–25 % of K = 16 equal requests; the failing request's callback chain simply stops; a watchdog that re-runs the last callback made it worse in a quick, unsaved 10-run trial). Not needed if proposed 1 is taken.
2. **Holder cancellation under `mutexlinger`:** if the request holding the lock is cancelled so that its `finally` never runs, the lock would stay held and block the isolate. Abort scenarios locally and on DOs recovered (holder aborted at 50 ms in `abort-first`), but no deployed stateless abort test was possible. A lock timeout is a cheap guard to add before shipping.
3. **Two request failures** in the deployed DO `mutexlinger` C = 16 throughput run (118/120 OK, p95 2.8 s; cause not captured, Workers torn down) and one in deployed `ctx` Worker C = 16. Possible lock starvation or platform limits; re-test with failure bodies recorded.
4. **I/O issued from a managed continuation** (a `fetch` called by C# after an `await`) was not tested; the C# here only awaits timers and a JS timer promise. Under `mutexlinger` continuations run in the owning request by construction (one call at a time); in a DO without the lock they might run in another event's context. Add to WT-ASYNC-PAR.
5. **Waiter polling cost** (`setTimeout(1)` per waiter) was measured in wall time only, not CPU time (Workers Logs); a long queue of waiters costs CPU on the isolate.
6. `alarm`, `queue`, `scheduled`, Workflow steps: concurrency not tested (S5 covered sequential pump use only).
7. Why DOs are exempt (§7) and the exact wedge mechanism (§8) are hypotheses.

## 14. Proposed spec changes

1. **DEC-65:** current: "Host-shim `waitUntil` timer pump… Untested: concurrent requests on one isolate (S2/S9)". Proposed: split. (a) For stateless entry kinds the generated host wraps every async managed call in a **per-isolate lock with in-request polling** and ends the request with a **linger until Mono has no pending background job** (max about 200 macrotasks), replacing the one-macrotask pump; sync calls bypass the lock. (b) For DO classes keep the one-macrotask pump and no lock. Evidence: §4, §5.1–5.2, §7, §8; `spikes/S10/worker/host.mjs` (`withMutex`, `lingerUntilIdle`).
2. **New DEC-66 (or amend DEC-65):** "Overlapping async managed calls on one stateless isolate fail (K−1 of K, permanent poisoning possible); the host serializes them; consequence: async throughput per isolate = 1/(managed wait time); the platform's isolate fan-out supplies parallelism." Evidence: §1, §5.4, §9.
3. **TR-18 / OQ-24:** current: "concurrent requests on one isolate are untested". Proposed: close for concurrency: confirmed failing for stateless entry kinds (mitigated by proposed 1), not reproduced for DOs (CI test WT-ASYNC-PAR, platform-behaviour dependency); keep open for `alarm`, `queue`, `scheduled`, Workflow (§13.6) and I/O from a continuation (§13.4). Add a risk: serialization cost; poisoned isolates under the baseline.
4. **New test WT-ASYNC-PAR (§12/§14 test lists):** K = 2, 4, 8, 16 overlapping async calls (equal, uneven, mixed sync/async), ≥ 50 bursts, on a stateless Worker (single-isolate proof by per-isolate arrival counter) and on a DO (RPC and `fetch`); deliberate wedge scenarios (client aborts of the first/non-first/all requests, short-then-long, cold concurrent burst) with recovery probes. Harness: `spikes/S10/scripts/{matrix,wedge}.mjs`.
5. **DEC-41:** current: isolates "not necessarily long-lived… no guarantee two requests reach the same instance". Proposed addendum: concurrent requests to a stateless Worker do share isolates (groups of up to 16 observed; one isolate served ≈ 2000 requests), so per-isolate concurrency is a correctness concern; DO instances were one isolate each (consistent with the existing half). Evidence: §9.
6. **DEC-15:** current: "…the memoised promise cannot cross requests (`handle_cross_request_promise_resolution`)". Proposed: "…a memoised promise created by a request that has ended can never settle (S1); a promise created by a live request is settled correctly from another live request (S10), so concurrent first requests may share the init promise." Decision unchanged. Evidence: §4 evidence 2; cold concurrent bursts pass under `mutexlinger` and in DOs.
7. **§6.1 host shim:** add the scheduler hook assertions (`Module.safeSetTimeout`, callback name `mono_wasm_schedule_timer_tick`, zero-delay background job) as part of the DEC-64 assertion set (`CFW2011`-style failure if absent), and the `run()` wrapper shape of `host.mjs`. Evidence: §3.
8. **Documentation (Troubleshooting / Limitations):** "A stateless Worker serves one async .NET call at a time per isolate"; "`blockConcurrencyWhile` around managed calls hangs"; "error code 1101 on every async call while sync works = poisoned isolate (host without the lock)". Evidence: §7, §8.
