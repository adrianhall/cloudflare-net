# Spike S10 result: concurrent async .NET invocations on one isolate

Spec: new spike (not yet in `02-specification.md` §12; see "Proposed spec changes"). Code: `spikes/S10/` (kept). Evidence: `spikes/S10/results/` (its README lists every file and how it was produced). Follows S5 §6 (the K−1-of-K failure) and S1 §4a (DEC-65). **Revision 2 (review fix round 1):** root cause re-traced and re-worded, the recommended lock hardened and re-measured, lock scope tested with real I/O, abort/wedge claims separated. Text that changed its claim is marked *(rev. 2)*.

## The three headings

- **What the spike builds:** a variant of the S1 host shim in `spikes/S10/worker/host.mjs` with selectable modes (the baseline plus candidate host-level fixes), a Worker `fetch` entry and a Durable Object (`Host`, RPC and `fetch`) that call the same S1 C# (`Interop.GreetAsync` = `Task.Delay` + a JS promise, `CallFetch`, `CallAsyncImport`, `Hello.Greet`), and a concurrency harness (`scripts/`: burst matrix, abort/wedge scenarios, root-cause traces, throughput). It ran under `cf dev` and deployed (Workers `cfnet-s10-*`, torn down).
- **What the spike shows:** why concurrent async C# invocations fail on one isolate (§4), which host-level fix makes them correct (§5, §10), what each fix costs (§5), whether Workers and Durable Objects need the same fix (§7: no), and what the "permanent wedge" is and is not (§8).
- **Why it is needed:** Workers send concurrent requests to one isolate and DOs interleave requests at awaits. S5 found that with K concurrent async requests exactly one succeeds. That makes the runtime incorrect under ordinary load, so it is architecture-level and could only be settled by reproducing and measuring it.

## 1. Summary *(rev. 2)*

**S10 complete (round 1 fixes done). All `cfnet-s10*` resources are torn down and verified gone by name (§12).**

- **Root cause, proven as far as the traces and the controlled experiments go (§4).** Mono arms **one** native timer for all managed timers; it belongs to the first overlapping request. The other requests await a managed task with **nothing of their own pending** (timers 0, I/O 0, `waitUntil` 0, recorded per request) and workerd cancels them after 4–8 ms ("hung"). A pure-JS experiment with no .NET isolates the rule: K requests that each await a promise created in their **own** context, all resolved from the first request's timer, lose K−1 requests (local waiters 0/30 OK, deployed stateless waiters 0/114 OK); K requests that await **one shared promise created by another request** (what concurrent first requests do with the init promise) lose none (160/160 deployed, 40/40 local). Deployed Durable Objects lose none in either variant (60/60). Not established: *why* workerd treats the two cases differently; the rule above is an empirical description.
- **Fix that works: a hardened host-level per-isolate lock, `mutexfifo` (§5).** FIFO ticket queue, waiters poll in their own request, a heartbeat in the holder's request, **release that does not depend on settling a promise that the holder's cancelled request created**, waiter and holder timeouts with a clear 503 + `X-CFW-Reason`, a fail-fast "runtime suspect" state with an isolate recycle (S8 trick), rescue of Mono timeouts that workerd cancelled, and an idle-aware linger. Local: 1000 bursts (Worker 600, DO 400), 7500 requests, K = 2–16, **0 failures, 0 FIFO violations in 900 checked groups**; extra stress of the final build: 300 bursts of K = 16 mixed and 100 K = 16 equal without a failure, but one stuck-holder event in another 99 mixed bursts (open issue 1). Deployed: **580 overlap groups (2725 requests proven on one isolate, up to 14 requests of one K = 16 burst on one isolate), 0 failures**, 400 DO bursts / 3000 requests, 0 failures; 18/18 deployed stateless and 21/21 DO client-abort scenarios healthy. Cost: one async managed call in flight per isolate (latency grows ≈ linearly with K, per-isolate async throughput ≈ 1 / call time); sync calls are unaffected.
- **The round-1 recommendation (`mutexlinger`) was incomplete (§5.5).** Its lock was released by the holder's own request. On a deployed stateless Worker, a client disconnect during a managed call left the lock held and the isolate failing async calls for minutes (an intermediate `mutexfifo` build with the same release design showed `held: w92` stuck with the Mono timer already rescued). `mutexfifo` fixes that (18 of 18 deployed stateless overlap/abort scenarios fully healthy, against 3 of 18 before).
- **The lock cannot be narrowed to "calls that avoid I/O" (§5.6).** Async C# that awaits a real host `fetch` fails without the lock on a stateless Worker exactly like the timer case (`CallFetch`: 2/20 bursts OK at K = 4, 0/20 at K = 8; a `fetch` issued from a continuation after `Task.Delay`: 0/5 bursts) and works with the lock (40/40 bursts); DOs work without it. Worst case with the lock: per-isolate throughput 1 / call latency (≈ 21 req/s for a 46 ms `fetch`, 2 req/s at 500 ms), against 167 req/s unserialized in a DO at C = 16.
- **Durable Objects need no fix.** With the unchanged DEC-65 pump: 1200 bursts local and 1200 deployed, K = 2–16, 0 failures; 12 local and 36 deployed wedge scenarios recovered. Why is not proven; `blockConcurrencyWhile` around the call breaks.
- **The "permanent wedge" is real, but "client abort" is not what causes it (§8).** Genuine mid-flight client aborts of a **single** request or of overlapping requests (baseline, local) wedged nothing (0/8); the wedges come from the overlap failure itself. Deployed, two isolates of the baseline Worker failed every async call **at every sample over 29 minutes** (same isolate ids from minute 0.7 to 29.1), while fresh isolates answered.
- **Per-request loop driving (`ctx`) is not shippable** (98 % of requests correct; unexplained lost wake-ups; 190 lines).

**Recommendation (§10):** ship `mutexfifo` for stateless entry kinds; no lock in Durable Object classes; document the throughput limit.

## 2. Environment

| Item | Value |
|---|---|
| `cf` / Wrangler / workerd | 1.0.0-rc.5 / 4.168.0 / workerd 1.20261123.1 (local); deployed on the test account |
| .NET payload | S1 Release publish output (snapshot in `spikes/S10/out/s1-publish`), staged by **S1's `stage.mjs` run with cwd=S10** (not copied, not edited), then S10's build-time assertions (§6). No managed code of its own. |
| Compat | `2026-11-17`, `no_nodejs_compat`, `no_nodejs_compat_v2` |
| Host | macOS arm64, Node 26.13.1; deploys and clients from one laptop. Local and deployed batches sometimes overlapped in time (CPU noise); comparisons inside one table are fair, across tables are not. Deployed tests on one Worker were run one at a time (a concurrent matrix and abort run on the same Worker contaminated each other once; those results are kept only as intermediate evidence). |
| Install *(rev. 2)* | `S10` is in the `spikes/package.json` workspaces list (that entry and the lockfile entry only); `cd spikes && npm install` creates `spikes/S10/node_modules`. The hand-made symlinks are gone. |
| Client | one `curl` process per request (a real connection, a real disconnect on abort); deployed requests carry the Access service token via `curl -H @file` |
| Isolate identity | module-scope id in every response; per-burst `arrived` counter (requests of one burst that reached that isolate, counted on arrival) |

## 3. What was built (`spikes/S10/`)

- `worker/host.mjs`: lazy runtime (as S1/S5), isolate id and counters, the trace facility, and the **mode switch** `MODE` (text binding, `S10_MODE`): `pump` (baseline), `mutex`, `mutexpoll`, `mutexlinger` (round-1 lock variants, kept for evidence), **`mutexfifo`** (hardened, §5), `keepalive`, `ctx`, `gate`. All modes hook **`Module.safeSetTimeout`** (the Emscripten hook `dotnet.runtime.js` calls for both of Mono's scheduling paths) and the global `clearTimeout` from the host after `create()`. No staged runtime file is edited. The layout this relies on is asserted at **build** time (§6).
- `worker/index.mjs`: routes `/async`, `/sync`, `/fetch` (C# awaits a host `fetch`), `/stuck` (C# awaits a JS promise that never settles), `/both` (diagnostic probe), `/js`, `/x/await` (the pure-JS experiment), `/info`, `/trace`, `/config`; `/do/<name>/<route>?via=rpc|fetch` into the `Host` DO. Failures of the host (`CfwError`) become HTTP 503 with `X-CFW-Reason`.
- `scripts/`: `matrix.mjs`, `abort.mjs`, `wedge.mjs`, `xawait.mjs`, `zombie.mjs`, `observe.mjs`, `diag-abort.mjs`, `stuck-deployed.mjs`, `rootcause.mjs`, `assert-runtime.mjs`, `summarize.mjs`, harness and batch scripts. `README.md` lists the commands.

## 4. Root cause, with evidence *(rev. 2)*

**The failure (local, pump, S5's finding reproduced).** K overlapping async calls: one succeeds, K−1 get HTTP 500 "Worker's code had hung" after 4–8 ms. Fresh isolate per cell, 5 bursts: equal K = 2/4/8/16 → requests OK 5/10, 5/20, 2/40, 1/80; mixed K = 2 (one async + one sync) 100/100, K ≥ 4 fail (`results/matrix-local-pump.log`).

**4.1 Per-request state at the time of cancellation (`results/trace-pump-k3.txt`).** Three overlapping `Task.Delay(200)` calls; the host registers, per request, what workerd can see of it (own Mono timers, pending I/O, `waitUntil` entries) when the managed call starts, and lists the requests still awaiting at every native timer fire:

```
call w2; sched timer 200 ms by w2; await w2: ownMonoTimers 1, pendingIo 0, waitUntil 0     <- the only native timer, armed in w2's context
call w3;  await w3: ownMonoTimers 0, pendingIo 0, waitUntil 0                                <- Mono's queue already has a due-earlier-or-equal timer: no sched
call w4;  await w4: ownMonoTimers 0, pendingIo 0, waitUntil 0
(+5 ms) client sees 500 "hung" for w3 and w4
(+200 ms) fire timer owner=w2; awaiting: w2 (1 own timer), w3 and w4 (0 own timers, signalAborted false, never settled); settle w2 ok
```

What the trace shows: the requests that fail are exactly those with **no pending work of their own** while awaiting a managed task, and the isolate's one native timer belongs to the request that survives. What it does **not** show: the moment of cancellation. The JS side is never told (`request.signal` is not aborted, the awaiting entries leak: by design, the leak is the evidence). The cancellation time (5–6 ms) comes from the client.

**4.2 Controlled experiment that isolates the rule, with no .NET (`scripts/xawait.mjs`, `results/xawait-*.json`).** K = 4 requests, delays 3 ms apart:

| Variant | What each request awaits | Local (pump host) | Deployed stateless Worker (co-location proven by `arrived`) | Deployed DO |
|---|---|---|---|---|
| `foreign` | one promise created by the first request, which also owns its timer | 40/40 OK | **112/112 waiters OK** (+48 creators) | 60/60 |
| `local` | a promise created in its **own** context; the first request's timer resolves all of them | creators 10/10, **waiters 0/30** | creators 46, **waiters 0/114** | **60/60 (waiters 45/45)** |

So a request whose only await is a promise **created in another request's context** is not cancelled, and a request whose only await is a promise **created in its own context** that nothing of its own can settle is. This is the pattern Mono produces (the JS promise returned by an exported async method belongs to the calling request; the continuation runs in the context that armed the native timer). A Durable Object event is not cancelled in either case.

**4.3 Reconciling the cold bursts.** In the cold-burst scenarios (`wedge-*-mutexlinger.log`, 4 concurrent first requests of a fresh isolate) requests 2..K await the shared `runtimePromise` created by request 1. That is the `foreign` row: they await a promise created by another request, so they are not cancelled although they have no timer of their own, and then each takes the lock with its own polling timers. (Under the baseline, the same cold burst wedged 1 of 2 local runs: the failure there is the later managed call, not the init.)

**4.4 Cross-request settling works while the creating request is alive.** The earlier text claimed that equal-delay `keepalive` works; that was wrong as a rate (matrix: **6/40** bursts OK at K = 4, 7/80 requests at K = 16, 1/5 at K = 4 uneven; `results/matrix-local-keepalive.log`). What is true: a fully OK run exists. `scripts/rootcause.mjs` (scenario D) found one on the first of up to 10 fresh isolates: `results/trace-keepalive-equal-ok.txt` shows w2 arming the timer, firing it in w2's context, and the C# continuations of **w3 and w4 settling (`settle ok`) although their promises were created in their own contexts**. That refutes "a promise can only be settled by the request that created it" for live requests; the failing `keepalive` runs fail for the reason in 4.5. The `ctx` traces (hundreds of `fire … cross: true`) agree but come from a lossy mode (§5) and are supporting, not primary, evidence.

**4.5 The single native timer dies with its owner (`results/trace-keepalive-uneven.txt`).** `keepalive`, delays 20/200/400 ms: w2 fires its timer, Mono re-arms the one native timer for the next due task **inside w2's context** (`sched timer 181 ms by w2`); w2 returns, workerd cancels the pending timeout, and w3/w4 hang until the client gives up.

**4.6 Managed code also runs outside any request context.** Events `sched bg … by "-"` are Mono background jobs scheduled from promise continuations that belong to no request; in the first `ctx` version `performance.now()` returned 0 there (`results/trace-ctx-clock-zero.txt`, event 47), breaking Mono's timer arithmetic.

**4.7 A promise created by a request that has ended cannot be relied on to settle *(new, deployed)*.** On a deployed stateless Worker, a client disconnect during a managed call left the lock held for minutes in an intermediate `mutexfifo` build that released the lock from `p.then(...)` (`p` = the promise Mono returned to the holder): `/info` of an affected isolate showed `held: {id: w92}` and `rescues: 1`, i.e. the Mono timer had been run by hand and the C# task could finish, yet the holder's promise never reached its callback (`results/fifo-v1-intermediate/diag-abort3.json`). This is consistent with S1's observation ("a promise created by a request that has since ended can never settle"). It is the cause I infer, not one I traced to workerd. `mutexfifo` no longer depends on it (§5).

**Refuted or not supported:** (a) "`clearTimeout` by request B cancels request A's timer": no `clear` event in any baseline or keepalive trace. (b) "cross-request settle is forbidden": refuted by 4.2 `foreign`/DO and 4.4. (c) A *lost wake-up* in `ctx` mode is observed, not explained.

## 5. Candidates and matrix

Counting: one burst = K requests issued together; "OK burst" = all K returned 200. Local = fresh `cf dev` per cell; `*` = stopped after 5 bursts with none OK. Deployed stateless cells are not whole bursts (requests fan out over isolates, §9): the table gives requests OK / requests **in overlap groups** (≥ 2 requests of one burst proven on the same isolate by `arrived`); "unexplained" = failures no success accounts for.

| Mode | What it does | Source added |
|---|---|---|
| `pump` | baseline, DEC-65 only | 0 |
| `mutex` | one async managed call per isolate, waiters woken by resolving a promise | 26 lines |
| `mutexpoll` | as `mutex`, waiters poll `setTimeout(1)` in their own request | same |
| `mutexlinger` | `mutexpoll` + idle-aware pump (round 1's recommendation) | ≈ 65 lines |
| **`mutexfifo`** | hardened lock *(rev. 2)*: FIFO tickets; holder heartbeat in its own request; orphan drain; waiter timeout (`lock-timeout`, default 30 s) and holder timeout (`runtime-suspect`, default 30 s) as 503 + `X-CFW-Reason`; suspect fail-fast + recycle; rescue of overdue Mono timeouts (250 ms); linger until Mono is idle, pruned and bounded (≤ 200 turns) | ≈ 330 lines of `host.mjs` in total with the trace and the other modes; the fix itself ≈ 190 lines (≈ 7 KB source) |
| `keepalive` | per-request poll timer, Mono untouched | 15 lines |
| `ctx` | Mono's timer and background slots re-implemented, driven from every in-flight request | ≈ 190 lines |
| `gate` | DO only: `blockConcurrencyWhile` | 3 lines |

The bundle is 3.1 MiB (3171 KiB upload, 1138 KiB gzip) in every mode; the fixes are below 10 KB of source.

### 5.1 `mutexfifo` design *(rev. 2)*

- **FIFO.** A call takes a ticket on arrival; only the head of the queue may take the lock; polling (`setTimeout(1)`) runs in the waiter's own request context (a waiter woken by another request is cancelled first, §4). A ticket that stops polling is dropped after `staleMs` (2 s); `request.signal` abort also removes it (the signal did not fire in any local or deployed run: `abortedWaiters` = 0 everywhere, so the stale rule is what works).
- **Holder liveness.** While its managed call is in flight the holder's request runs a 5 ms heartbeat. It keeps that request busy (it can never look idle) and proves liveness. If the heartbeat is silent for `holderStaleMs` (250 ms) the holder is an **orphan** (its request was cancelled). The lock is then released once Mono has had no pending entry for `drainGraceMs` (60 ms), after rescuing overdue timeouts. Limitation: an orphan that is waiting on a JS promise (an in-flight `fetch`) shows no Mono entries and is released early.
- **What happens to a holder that never releases (decided *(rev. 2)*).** (1) Its request is cancelled: orphan path above, about 0.4–0.9 s. (2) Its request is alive but the call never completes: after `holdTimeoutMs` (30 s) any acquirer marks the runtime **suspect**: every later async call fails fast with 503 `X-CFW-Reason: runtime-suspect`, and the failing request ends the isolate after its response with S8's JS-memory allocation (`RECYCLE=1`; in-flight bystanders get 1102 / "isolate exceeded its memory limit", as S8 warned). (3) A waiter that has waited `lockTimeoutMs` (30 s) gets 503 `lock-timeout`. All three timeouts are per-request overridable for tests (`lt`, `ht`, `stale`, `hstale`, `grace`, `overdue`).
- **Rescue.** Mono timeouts that workerd cancelled (their request ended) never fire and never clear; Mono's own "already scheduled" state then wedges every later async continuation. The host records every Mono timeout (func, due) and any entry overdue by `overdueMs` is run by hand from a live context (Mono tolerates a spurious or doubled tick/background job). `overdueMs` is 250 ms, not 20 ms: a 20 ms threshold fired spuriously under CPU load and was suspected in two stuck-holder events of an intermediate build (§13).
- **Linger.** After the handler: at least one macrotask, then until no Mono entry is pending (after rescuing overdue ones, so a cancelled entry cannot keep it spinning), at most 200 turns. Replaces the earlier version that read entries cancelled timeouts never remove.

### 5.2 Correctness, Worker `fetch`, local (requests OK / total; bursts OK in brackets)

| Mode | equal K=2/4/8/16 | uneven K=2/4/8/16 | mixed K=2/4/8/16 | All cells |
|---|---|---|---|---|
| `pump` | 5/10, 5/20, 2/40, 1/80 (0 OK) | 2/10, 1/20, 1/40, 1/80 (0 OK) | 100/100 (50/50), 11/20, 21/40, 41/80 | 191/540 requests |
| `mutex` | 1/10, 1/20, 1/40, 1/80 | 1/10, 1/20, 1/40, 1/80 | 100/100 (50/50), 11/20, 21/40, 41/80 | 181/540 |
| `mutexpoll` | K=4,16: 40/40, 160/160 | not run | K=4,16: 40/40, 160/160 | 400/400 |
| `mutexlinger` (round 1) | 100/100, 200/200, 400/400, 800/800 | not run | same | 3000/3000 |
| **`mutexfifo`** *(rev. 2)* | **100/100, 200/200, 400/400, 800/800 (50/50 each)** | **same (50/50 each)** | **same (50/50 each)** | **4500/4500 requests, 600/600 bursts; FIFO 0 violations in 550 checked groups (900 with the DO cells)** |
| `keepalive` | K=4: 6/40 (1/10 OK), K=16: 7/80 | K=4: 1/20, K=16: 1/80 | not run | 15/220 |
| `ctx` | 100/100, 197/200, 381/400, K=16 61/80 | 100/100, 200/200, 400/400, 798/800 | 100/100, 197/200, 396/400, 780/800 | 7420/7560 (98.1 %), 1046/1110 bursts |

`mutexfifo` on the local DO: equal and mixed, K = 2–16, 400/400 bursts, 3000/3000 requests. `results/matrix-local-*.log/.json`.

### 5.3 Correctness, deployed

| Mode | Stateless Worker (overlap groups) | DO RPC (8 cells × 50 bursts) | DO `fetch` |
|---|---|---|---|
| `pump` | 217 groups: 416/679 requests OK; **3333 unexplained failures** (wedged isolates) | 600/600 bursts, 4500/4500 | 600/600, 4500/4500 |
| `mutexlinger` (round 1) | 631 groups, 2513/2513 OK | 400/400, 3000/3000 | 400/400, 3000/3000 |
| **`mutexfifo`** *(rev. 2)* | **580 groups, 2725/2725 requests OK, 0 unexplained; K=16 groups up to 14 requests on one isolate; FIFO 0/818 checked** | **400/400 bursts, 3000/3000** | not run |
| `ctx` | 867 groups: 2675/2717 OK (98.5 %) | 599/600, 4499/4500 | 600/600, 4500/4500 |
| `gate` | = `pump` | 0/30 bursts | 0/30 |

### 5.4 Latency and throughput

Equal shape, 100 ms managed delay, client-side `curl` ms p50/p95:

| Env / target | `mutexfifo` K = 2 / 4 / 8 / 16 | `pump` or `ctx` (no lock) |
|---|---|---|
| local Worker | 160/214, 262/424, 471/841, 891/1664 | `ctx` 113/118, 114/120, 110/119, 109/112 |
| local DO RPC | 161/219, 268/432, 475/852, 927/1704 | `pump` 113/117, 114/118, 115/118, 114/119 |
| deployed Worker | 300/377, 365/520 (K = 8, 16 spread over isolates) | `ctx` 212/232 (K=2) |
| deployed DO RPC | 271/324, 382/525, 600/939, 1024/1752 | `pump` 220/236, 217/237, 220/238, 222/243 |

The lock adds about (K − 1) × (call time + ≈ 5 ms) for the last waiter: K = 16 and a 100 ms call cost ≈ 0.9 s p50 and 1.7 s p95.

Throughput, closed loop, 50 ms managed delay (req/s; failures in brackets):

| Env / target / mode | C=1 | C=4 | C=16 | sync C=16 |
|---|---|---|---|---|
| local Worker `mutexfifo` | 13.3 | 18.2 | 18.2 | 312.6 |
| local DO RPC `mutexfifo` | 12.3 | 17.8 | 16.2 | 315.5 |
| local DO RPC `pump` (no lock) | 12.0 | 56.2 | 221 | 298 |
| deployed Worker `mutexfifo` | 5.7 | 21.2 | 43.7 (spreads over isolates) | 133.6 |
| deployed DO RPC `mutexfifo` | 5.7 | 18.8 | 18.6 (0 fail) | 120.3 |
| deployed DO RPC `pump` | 5.1 | 20.2 | 67.9 | 118 |

C=1 is bounded by curl process start. Serialized ceiling ≈ 1 / (50 ms + ≈ 5 ms) ≈ 18 req/s per isolate, as measured. **Sync calls are unaffected.** The earlier 2 failures of the deployed DO `mutexlinger` run at C = 16 did not recur with `mutexfifo` (0/120).

### 5.5 What changed from round 1 and why *(rev. 2)*

Round 1 recommended `mutexlinger` on 3000/3000 and 631 clean overlap groups. The review asked for abort and stuck-holder tests against a deployed stateless Worker; they failed for the intermediate hardened build (FIFO + timeouts, lock released from the managed promise's callback):

| Deployed stateless Worker, 3 runs per scenario | overlap-only | single-abort | owner-abort-seq | holder-abort | waiters-abort | all-abort |
|---|---|---|---|---|---|---|
| intermediate build (lock released from the promise callback) | 3 healthy | 2 WEDGED, 1 recovers | 2 recovers, 1 WEDGED | 1 degrades, 2 WEDGED | 3 WEDGED | 3 WEDGED |
| final `mutexfifo` (heartbeat, orphan drain) | 3 healthy | 3 healthy | 3 healthy | 3 healthy | 3 healthy | 3 healthy |

("WEDGED" is the script's label: failing probes in both the first and the last probe wave. The probe sends 6 concurrent requests, so they land on several isolates and 1–5 of 6 failed per wave, not all.) (`results/fifo-v1-intermediate/abort-deployed-mutexfifo-worker.log`; probe failures were `ok/timeout`, i.e. sync OK, async hung for 3 s, plus `error code: 1102` answers, consistent with suspect isolates being recycled after the 30 s hold timeout (inferred, not traced); isolates stayed bad for minutes and were healthy again when sampled about 15 minutes later.) With the heartbeat and the orphan drain: **18/18 healthy**, 6/6 probes OK in every wave (`results/abort-deployed-mutexfifo-worker.log`); sampled lock stats over 6 isolates / 3574 requests afterwards: `orphans` 24, `orphanReleases` 24, `rescues` 13, `holdTimeouts` 0 (`results/deployed-fifo-lock-stats.txt`), so the orphan path really ran on the deployed isolates. `mutexlinger` itself was torn down before this finding and was not re-run; its release design (in the holder's own request) has the same exposure.

### 5.6 Lock scope: does async C# that awaits real I/O need the lock? *(new)*

Local, K = 4 and 8, equal delays, 20 bursts per cell (`results/scope-local-*.log`):

| Managed call | No lock (`pump`), Worker | No lock, DO RPC | `mutexfifo`, Worker | `mutexfifo`, DO RPC |
|---|---|---|---|---|
| `CallFetch` (C# awaits one host `fetch`, issued from the call's own context) | **K=4: 2/20 bursts OK (8/80 requests); K=8: 1/20 (8/160)**, isolate wedged | 20/20, 20/20 | 20/20, 20/20 | 20/20, 20/20 |
| `GreetAsync` with `hostDelay` doing a `fetch` after `Task.Delay` (I/O issued from a continuation that runs in another request's context) | **0/5 bursts OK** (K=4 3/20 requests, K=8 1/40), stopped early | 20/20, 20/20 | 20/20, 20/20 | 20/20, 20/20 |

So awaiting real I/O does **not** exempt a call: the request is not idle while its own `fetch` is pending, but the managed continuation and any second I/O issued from a continuation still go through Mono's single timer/background state in the wrong context, and the baseline fails and wedges the isolate. **Verdict: the lock cannot be narrowed by call kind;** it stays per isolate for every async managed call on stateless entry kinds. Worst-case throughput when I/O-heavy calls are serialized: 1 / latency per isolate, measured with a 46 ms `fetch`: **21.7 req/s** (Worker, C = 16) and **19.8 req/s** (DO) with the lock, against **166.9 req/s** unserialized in a DO at C = 16 (local); 500 ms calls would give 2 req/s per isolate, and the lock timeout (30 s) bounds the queue wait at 60 such calls. The platform's fan-out across isolates is the only parallelism (deployed C = 16: 43.7 req/s over several isolates for 50 ms calls).

### 5.7 Other candidates

`keepalive` and `ctx` as before (§4.4–4.6): `ctx` keeps Mono's timer and background slots in the host and drives them from every in-flight request, which is correct for 98 % of requests and loses wake-ups in the rest (unexplained; a watchdog made it worse in a quick, unsaved 10-run trial). `gate` (DO `blockConcurrencyWhile` around each call) hangs every concurrent call (local 3/110, deployed 4/220 requests OK; the DO then reports `A call to blockConcurrencyWhile() … waited for too long`).

## 6. Size and build-time checks *(rev. 2)*

The scheduler hook depends on one runtime layout: `Module.safeSetTimeout` is what `dotnet.runtime.js` calls for the native timer (a named function `mono_wasm_schedule_timer_tick`) and for the zero-delay background job (a minified local). The host tells them apart by that name. This is **no longer checked at run time**: `scripts/assert-runtime.mjs` (run by `scripts/build.mjs` after S1's stage step, DEC-64 style, exact match counts, failure message "CFW2011-class failure") asserts, on the staged files: A1 the named timer function exists once; A2 it is passed to `safeSetTimeout` exactly once; A3 the background job is one zero-delay `safeSetTimeout` guarded by a flag; A4 there are exactly three `safeSetTimeout` call sites (the third is the WebSocket close path); A5 the Emscripten glue exports `Module['safeSetTimeout']`; A6 the glue's `safeSetTimeout` keeps the runtime alive and runs the callback as a user callback. All six pass on the S1 payload. The host keeps only a `typeof Module.safeSetTimeout === "function"` guard.

## 7. Durable Object findings

- **Interleaving at await points occurs, but does not fail.** `pump` (DEC-65 only) in a DO, RPC and `fetch`, K = 2/4/8/16, equal/uneven/mixed, 50 bursts per cell: 600/600 bursts, 4500/4500 requests per target locally and per target deployed. Cold concurrent bursts and client aborts at 50/100 ms: 36/36 deployed scenarios per mode recover (108/108 over `pump`, `ctx`, `mutexlinger`); locally 12/12 under `pump`. With `mutexfifo`: 21/21 deployed abort scenarios healthy and 400/400 bursts.
- **Input/output gates do not serialize these calls** (gates close around storage only).
- **Why DOs are exempt is not proven.** The `xawait` DO row shows a DO event is not cancelled even when its only await is a promise created in its own context and resolved from another event (60/60). I found no documentation of this; treat it as platform behaviour that could change and keep the WT-ASYNC-PAR test on DOs in CI.
- **Local `cf dev` runs the Worker and its DOs in one isolate.** A wedged stateless Worker wedged the DO cells that followed (first local runs, discarded and rerun with a fresh `cf dev` per cell). Deployed, a DO name is its own isolate.
- **`blockConcurrencyWhile` around each managed call (`gate`) breaks** (§5.7).
- **Stuck holder in a DO (deployed, pinned): recovers.** A never-completing call followed by normal calls with `lt=ht=2000`: the first normal calls got 500 "Durable Object's isolate exceeded its memory limit and was reset" (the recycle; S8's bystander effect), the next call and all probes were 200 on the fresh isolate: 3/3 scenarios (`results/abort-deployed-mutexfifo-do.log`).
- **Same fix?** No lock is needed in a DO; `mutexfifo` is also correct there and merely slower (DO async C = 16: 221 req/s `pump` vs 16–19 req/s locked, local).

## 8. The "permanent wedge" *(rev. 2)*

**What it is.** A baseline isolate on which every async managed call fails (sync works) for as long as I looked. The overlap failure creates it; a client abort is **not** needed.

**Client abort, separated from overlap (`scripts/abort.mjs`, baseline `pump`, local, 2 runs each, fresh isolate per run; `results/abort-local-pump.log`).** Aborts happen while the request is genuinely in flight (in the baseline the non-first overlapping requests are already dead after ~5 ms, so only the single and sequential scenarios are valid abort tests there):

| Scenario | Result |
|---|---|
| overlap only (K = 4, 200 ms, nobody aborts) | healthy 2/2 |
| **single request, client disconnects at 150 ms of a 500 ms call** | **healthy 2/2** |
| call aborted at 100 ms, then one call alone at +120 ms | healthy 2/2 |
| K = 4, 500 ms, the first (holder) disconnects at 150 ms | healthy 2/2 |
| K = 4, 500 ms, all disconnect at 150 ms | healthy 2/2 |
| K = 4, 500 ms, the three non-first disconnect at 150 ms (they had already returned 500) | **WEDGED 2/2** |

So mid-flight aborts did not wedge the baseline locally (0 of 8 genuine abort runs). The wedge in the last row is the overlap failure (the "aborted" requests were already dead), and it is not explained why the K = 4, 200 ms overlap above stayed healthy while this one did not (call length 500 vs 200 ms is the only difference). The earlier statement "a client disconnect of the non-first requests wedged the isolate 2/2" is withdrawn as worded. Overlap alone wedges larger bursts: baseline K = 16 equal, recovery probes passed in 0/5 bursts; K = 8, 4/5 (`results/matrix-local-pump.log`).

**Deployed, observed over time (`scripts/observe.mjs`, `results/observation-pump.log`).** The baseline Worker was poisoned with 15 bursts of K = 16 (32/240 requests OK), then every ≈ 3.5 minutes 12 sequential `/both` requests (sync call, async call raced against a 3 s timer) were sent for 9 samples (29 minutes):

| Sample (min) | 0.7 | 4.3 | 8 | 11.5 | 15 | 18.6 | 22 | 25.6 | 29.1 |
|---|---|---|---|---|---|---|---|---|---|
| async OK / 12 | 0 | 0 | 0 | 1 | 4 | 1 | 4 | 0 | 2 |

Isolates **97093627** and **a8325466** answered in all 9 samples (29 requests each, from minute 0.7 to minute 29.1) and **failed every async call: 0 of 29 each** (n = 1–5 per isolate per sample); isolates that appeared later (e.g. f9949ca6, 21221ea5) answered async calls normally. So at least two isolates stayed poisoned for ≥ 29 minutes with unchanged ids; the platform did not recycle them. Earlier single-sample result (`results/deployed-pump-poisoned-isolates.txt`): 3 of 3 sampled isolates failing right after the matrix.

**Mechanism (best-supported hypothesis, not directly traced):** Mono's flags (background job, timer handle) stay set when the context that owns the pending timeout ends first; nothing re-arms them. Support: sync-works/async-fails signature; Mono entries armed from contexts that end (`sched bg by "-"`); `mutexpoll` (one-macrotask pump) hung deployed while an idle-aware linger fixed it in round 1; the rescue counters of `mutexfifo` (13 rescues deployed) show cancelled Mono timeouts do occur. I did not capture a trace of a wedged baseline isolate.

**Hardened mode:** deployed stateless: 18/18 abort scenarios healthy; DO 21/21; local 24/24 (`results/abort-*-mutexfifo*.log`). Orphan drain (deterministic, `scripts/zombie.mjs`): a holder whose request context vanished after starting a 500 ms call; 3 normal calls then waited ≈ 915 ms and succeeded, 5/5 runs, `orphans` = `orphanReleases` = 5.

## 9. Isolate behaviour on deployed Workers *(rev. 2)*

Concurrent requests to a stateless Worker spread over isolates but do co-locate. Evidence is the `arrived` counter, summarised as group-size histograms (`grp.sizes` in `results/matrix-deployed-mutexfifo.json`; failed responses carry no isolate id, so groups are known from successes). Deployed `mutexfifo`, 8 stateless cells (equal and mixed, K = 2–16, 50 bursts each): 580 overlap groups of size ≥ 2; the whole-cell histogram of requests per isolate per burst is {1: 275, 2: 180, 3: 102, 4: 58, 5: 65, 6: 63, 7: 13, 8: 15, 9: 21, 10: 9, 11: 21, 12: 27, 13: 5, 14: 1}. **The largest K achieved on one isolate was 14** (K = 16 equal; 12 for K = 16 mixed; 7 for K = 8; 4 for K = 4; 2 for K = 2); the earlier "up to 16 on one isolate" claim is withdrawn (it was never shown; the earlier measured maximum was 8). A single isolate served ≈ 2000 requests (baseline). This is evidence against reading DEC-41's "isolates are not shared" as "one request at a time": stateless isolates are shared by concurrent requests. A DO name is the reliable single-isolate unit.

## 10. Recommendation *(rev. 2)*

1. **Stateless entry kinds (`fetch`; the same code for `queue` and `scheduled`; Workflow steps and `alarm` to be tested): ship `mutexfifo`.** One async managed call in flight per isolate, FIFO, in-request polling, holder heartbeat, orphan drain, rescue of cancelled Mono timeouts, linger until Mono is idle, 30 s lock/hold timeouts surfacing as 503 + `X-CFW-Reason`, runtime-suspect fail-fast plus recycle. Sync calls bypass the lock. It replaces the DEC-65 pump for these entry kinds.
2. **The lock is per isolate and not narrowable by call kind** (§5.6): calls that await real I/O need it too.
3. **Durable Object classes: no lock; keep the DEC-65 pump.** 100 % correct in 2400 bursts and 48+21 abort/wedge scenarios, but a platform-behaviour dependency; make it a CI test.
4. **Do not ship** `ctx`, `keepalive`, `mutex`, `mutexpoll`, `mutexlinger` (superseded), `gate`.
5. **Document the limitation:** async throughput per isolate = 1 / call latency (§5.4, §5.6); the platform's isolate fan-out is the parallelism.

## 11. Effect on DECs and risks *(rev. 2)*

- **DEC-65 (timer pump):** not sufficient on stateless entry kinds. Overlapping async calls fail (K−1 of K) and can poison an isolate for ≥ 29 minutes; the one-macrotask linger is itself unsafe under overlap. Amend as proposed 1–2. The pump stays correct for DOs (measured).
- **DEC-15 (Lazy startup):** the decision stands. Concurrent first requests may share the init promise: a promise created by another live request does not cancel its waiters (§4.2 `foreign`: 160/160 deployed; cold bursts pass under `mutexlinger`). The sentence "the memoised promise cannot cross requests" is correct only for a promise whose creating request has **ended** (S1); reword as proposed 6.
- **DEC-41 (isolate assumption):** stateless isolates are shared by concurrent requests (§9); DO instances were one isolate each (consistent). Per-isolate concurrency is a correctness requirement.
- **TR-18:** re-scoped, see proposed 3. **New risks:** serialization cost; recycle bystander effect (1102 for in-flight requests on a suspect isolate); reliance on workerd's DO behaviour.

## 12. Resources and teardown

Created: Workers `cfnet-s10-pump`, `-mutexpoll`, `-mutexlinger`, `-ctx`, `-gate` (round 1), `-mutexfifo`, `-fifotrace` (round 2), each with the `Host` Durable Object class, custom domain, Access app and policies `cfnet-s10-<name>-service` / `-admin`. All torn down with `npx spike teardown` and verified by name (Worker, Access app, both policies, custom domain: gone; shared service token `cfnet-spikes` kept by design). Logs: `spikes/S10/results/teardown-<name>.log` (round 1: `pump`, `mutexpoll`, `mutexlinger`, `ctx`, `gate`; round 2: `mutexfifo`, `fifotrace`, `pump` again after the round-2 redeploy). No Queue, Workflow or other binding was created.

## 13. Deviations and open issues

**Deviations (planned → actual, reason):**
- Round 1: "assertion-guarded patch in `spikes/S10`" → run-time hook with start-up assertions; **round 2: those assertions moved to build time** (`assert-runtime.mjs`) as the review asked.
- Matrix scope reduced for time (see the per-table notes); in round 2 the hardened lock ran equal/mixed/uneven locally on the Worker and equal/mixed on the DO and deployed Worker/DO RPC (DO `fetch` and deployed uneven omitted: the delay shape has no effect on a serialized mode).
- Local cells use a fresh `cf dev` per cell. Local `cf dev` runs Worker and DO in one isolate.
- **Intermediate builds, kept as evidence but superseded** (`results/fifo-v1-intermediate/`): the first hardened build released the lock from the managed promise's callback; its deployed abort failures led to the heartbeat/orphan design. A concurrent matrix and abort run on the same deployed Worker contaminated each other once; the abort run was stopped and redone alone.
- The deployed stateless stuck-holder test cannot pin an isolate; `stuck-deployed.mjs` proves co-location by the answers (3 of 8 attempts co-located), see open issue 3.
- The `recycle` (S8 trick) is off locally (`RECYCLE=0`: nothing to hit) and on deployed (`S10_RECYCLE=1`); the stuck-holder local runs therefore end "suspect, fail-fast" and stay there by design.

**Open issues:**
1. **Rare stuck-holder events under mixed K = 16 load, not explained.** Three events in local runs ((a) and (b) possibly while other local jobs were running, not controlled; (c) with tracing on): (a) one K = 16 equal burst of the first hardened build (default 30 s timeouts; "holder w12 held the lock longer than 30000 ms", isolate suspect afterwards); (b) one mixed K = 16 cell of an intermediate build (37/50 bursts OK, `results/fifo-v1-intermediate/matrix-local-mutexfifo-worker.log`); (c) **one burst of the final build**: 98 of 99 mixed K = 16 bursts OK, then 3 requests timed out and `lockTimeouts` 1 / `orphans` 1 / `orphanReleases` 1 / `rescues` 1 appeared (short test timeouts `lt=4000`, `ht=3000`, trace on; `results/stress-fifo-final.log`, `results/stress-fifo-final-failure.json`; the 4000-event trace buffer was full before it, so no trace). That is a managed call that did not complete for ≥ 3 s although it was the only one in flight; the hold timeout converted it to a clean failure. Not reproduced since: final build 100/100 equal K = 16 bursts, and A/B runs of 300 mixed K = 16 bursts each, **with sync calls bypassing the lock (300/300 OK) and taking it (`mutexfifo-all`, 300/300 OK)** (`results/ab-*.log`), so the A/B is underpowered (about 1 event per ≈ 400 bursts) and does not show that locking sync calls is unnecessary or necessary. Earlier suspects (rescue threshold 20 ms; idle holder) were changed (250 ms; heartbeat) before event (c), which therefore remains. The 30 s default hold timeout bounds the damage per event; production needs the 503 + recycle path (§5.1) and a metric for it.
2. **`ctx` lost wake-up** unexplained (not needed if the recommendation is taken).
3. **Stateless deployed stuck-holder is not clean:** after a never-completing call whose client gives up at 1 s, the co-located normal calls succeed (the orphan drain freed the lock), but later probes showed intermittent `ok/timeout` and 1102 on isolates for up to 20 s (probe waves 4/6 to 6/6). A never-settling JS promise held by Mono, the persistent `lt/ht = 2000` overrides, and recycles of other suspect isolates are all candidates; not diagnosed. The pinned DO case recovers cleanly.
4. **Aborts via `request.signal`** never fired (deployed or local); the design uses heartbeat staleness instead. Client aborts of requests on a DO behaved like normal completion in every run.
5. **Early release of an orphan that awaits a JS promise** (e.g. an in-flight `fetch`): the next call may overlap its continuation. Not measured.
6. **Waiter polling cost** is measured in wall time only (no CPU time from Workers Logs).
7. `alarm`, `queue`, `scheduled`, Workflow steps: concurrency not tested.
8. Why DOs are exempt (§7), why workerd treats foreign and local promises differently (§4.2), the exact wedge mechanism (§8) and the cause of §4.7 are hypotheses.
9. `error code: 1101` (a hung cancellation deployed, as far as I can tell) appeared on a few non-co-located normal requests in the deployed stuck-holder runs (3 of 16); cause not diagnosed.

## 14. Proposed spec changes *(rev. 2)*

1. **DEC-65:** current: "Host-shim `waitUntil` timer pump… Untested: concurrent requests on one isolate (S2/S9)". Proposed: split. (a) For stateless entry kinds the generated host wraps every async managed call in a **per-isolate FIFO lock** (polling in the request, holder heartbeat, orphan drain, rescue of cancelled Mono timeouts), ends the request with a **linger until Mono is idle** (≤ about 200 macrotasks) instead of one macrotask, and fails with 503 + `X-CFW-Reason` (`lock-timeout`, `runtime-suspect`) after configurable timeouts (default 30 s), recycling the isolate when the runtime is suspect. Sync calls bypass the lock. (b) DO classes keep the one-macrotask pump and no lock. Evidence: §4, §5, §7, §8; `spikes/S10/worker/host.mjs` (`acquire`, `startHeartbeat`, `rescueOverdue`, `lingerUntilIdle`).
2. **New DEC-66 (or amend DEC-65):** "Overlapping async managed calls on one stateless isolate fail (K−1 of K) and can poison the isolate for ≥ 29 minutes; the lock is per isolate and applies to every async managed call, including calls that only await I/O; async throughput per isolate = 1 / call latency." Evidence: §1, §5.4, §5.6, §8.
3. **TR-18 / OQ-24:** current: "concurrent requests on one isolate are untested". Proposed: closed for concurrency (confirmed failing for stateless entry kinds, mitigated by proposed 1; not reproduced for DOs, CI test WT-ASYNC-PAR, platform-behaviour dependency); open for `alarm`, `queue`, `scheduled`, Workflow and for I/O after an orphaned call (§13.5, 13.7). New risks: serialization cost, recycle bystander effect, poisoned isolates under the baseline.
4. **New test WT-ASYNC-PAR:** K = 2, 4, 8, 16 overlapping async calls (equal, uneven, mixed sync/async; timer-only and `fetch`-based), ≥ 50 bursts, on a stateless Worker (co-location proven by a per-isolate arrival counter) and a DO (RPC and `fetch`); client-abort scenarios with genuine in-flight aborts; a stuck-holder scenario; recovery probes after each. Harness: `spikes/S10/scripts/{matrix,abort,xawait}.mjs`.
5. **DEC-41:** current: isolates "not necessarily long-lived… no guarantee two requests reach the same instance". Proposed addendum: concurrent requests to a stateless Worker do share isolates (up to 14 of a 16-request burst observed on one; a single isolate served ≈ 2000 requests), so per-isolate concurrency is a correctness concern; DO instances were one isolate each. Evidence: §9.
6. **DEC-15:** current: "…the memoised promise cannot cross requests (`handle_cross_request_promise_resolution`)". Proposed: "a promise created by a request that has **ended** can never settle (S1); a promise created by another **live** request does not cancel its waiters, and a promise created by a live request is settled correctly from another live request's context (S10 §4.2, §4.4), so concurrent first requests may share the init promise. Why workerd distinguishes a foreign promise from one created in the waiting request's own context is not established." Decision unchanged. Evidence: §4.2 (`foreign` 160/160 deployed), cold bursts under `mutexlinger`.
7. **§6.1 host shim / DEC-64:** add the scheduler-hook layout assertions (A1–A6 of `assert-runtime.mjs`) to the build-time assertion set (`CFW2011`-class failure if the runtime layout changes), and the `run()` wrapper shape of `host.mjs`. Evidence: §6.
8. **Documentation (Troubleshooting / Limitations):** "a stateless Worker serves one async .NET call at a time per isolate"; "`error code: 1101`/`ok/timeout` on every async call while sync works = poisoned isolate (host without the lock)"; "503 `X-CFW-Reason: runtime-suspect` = the lock holder never completed; the isolate is recycled and in-flight requests on it fail with 1102"; "`blockConcurrencyWhile` around managed calls hangs". Evidence: §5.1, §5.7, §8.
