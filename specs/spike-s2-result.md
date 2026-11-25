# Spike S2 — startup and cold start: result (chunk A of 2)

**Status: chunk A of 2 done.** Measured: (a) stateless first request, (b) Durable Object activation, (c) Worker → DO chain with both cold, using **platform-reported CPU and wall time per invocation** (Workers Logs). Not done (chunk B): partial-eager with a loader patch, JIT vs AOT, ICU vs invariant startup, the Orders skeleton (D1 + Workflow stub), the Eager decision restated with the full data set (restated provisionally in §7). Code: `spikes/S2/` (README there). Raw data: `spikes/S2/results/` (README with the regenerating commands). Date of measurements: 2026-11-25, one session.

## 1. Environment

| Item | Value |
|---|---|
| Account / zone | the shared spikes test account; custom domain `cfnet-s2.cfapps.uk` behind Access (DEC-63), service token `cfnet-spikes` |
| Runtime build | the S1 Release Lazy Worker (`.bin` assemblies, invariant globalization, relinked wasm), compat date 2026-11-17, `no_nodejs_compat*` flags. Upload 3172–3174 KiB raw / 1138.3–1138.7 KiB gzip (S1: 3170 / 1137.5; +Counter class and the S2 JS) |
| Tools | `cf` 1.0.0-rc.5 (Wrangler 4.168.0 as delegated builder), Node 26.13.1, .NET SDK 11 runtime pack 11.0.0 |
| Client | one MacBook (arm64, macOS) in Manchester (GB), **behind Cloudflare WARP**, requests through Cloudflare Access with the service token; curl pinned to the resolved IP |
| Where the Worker ran | `request.cf.colo` = `AMS-DOG` for every request (the entry colo seen from this vantage; `cf-ray` suffix `AMS`). A subrequest from the Worker to `workers.cloudflare.com/cf.json` reports the colo the isolate runs in: `AMS-DOG`. Durable Objects: `AMS` and `LHR` by default |
| Second region | Worker `cfnet-s2-use` with Targeted Placement `aws:us-east-1`: the Worker ran in `IAD`, its DOs in `IAD` and `EWR` (same laptop, same Access path) |
| DO region hint | `locationHint: "apac"`: DOs ran in `KIX`, `NRT`, `HKG`, `SIN`, `ICN` |
| Observability | `observability: { enabled, logs: { invocationLogs: true, headSamplingRate: 1 } }` in `cloudflare.config.ts` |

## 2. What was built

- **`spikes/S2/worker/index.mjs`**: routes `/hello` (a), `/do` (b, the Worker only forwards), `/chain` (c: Worker starts .NET, then calls the DO), `/js` and `/dojs` (controls: the same bundle answering without starting .NET; a plain JS DO), `/async` and `/pump` (timer-pump verification). Each response carries the run id `rid`, a per-isolate random id, the per-isolate request number (proves a cold request really was the first in its isolate) and optionally linear/managed memory and the isolate's colo.
- **DO `Counter`** (`exports.durableObject({ storage: "sqlite" })`): the constructor starts `ctx.blockConcurrencyWhile(() => ensureRuntime())`, so the instance boots its own .NET runtime before its first call (DEC-15, DEC-41); the method `hit()` (RPC) or `fetch()` calls the C# `[JSExport] Counter.Increment()` (state in a C# static, i.e. inside that instance's runtime) and `IncrementAsync(ms)` (`Task.Delay`, for the pump test).
- **S1 reuse, nothing copied into git**: `scripts/build.mjs` stages S1's `host.mjs` and `prelude.mjs` into `worker/` (git-ignored) and runs S1's `build.mjs`/`stage.mjs` with the S2 directory as cwd (thin forwarder `scripts/stage.mjs`); `dotnet/HelloWorker.csproj` links S1's `Program.cs` unchanged and adds `Counter.cs`. The csproj repeats S1's property block (a project file cannot be imported from another SDK project); that duplication is the one thing not shared.
- **Harness `scripts/cold.mjs`** (one command per scenario, see README). Per run: `cf deploy --message …` (new version → new isolate; parses Version ID, Worker Startup Time and upload size from its output), first request through the service token, then requests 2…10 on the same Worker/DO (request 2 with `mem=1`, request 3 with `where=1`), then **after all runs** the platform events are read from Workers Logs and matched to the run by `rid`, or for DO invocations by the DO id (`ctx.id.toString()` returned in the body equals the event's `durableObjectId`). A run counts as a valid cold run only if: HTTP 200; the response says first request in a fresh Worker isolate (a, c) or first call on the DO instance in a fresh DO isolate (b, c); the Worker event's `scriptVersion` equals the version the deploy just reported (right after a deploy the previous version can still answer for a moment; seen in the first `do` batch and excluded then, see §5, item 2).
- **`spikes/shared`** (owned this chunk): `lib/measure.mjs` (percentiles, curl timing capture, Workers Logs query, event matching; unit tests in `test/measure.test.mjs`, 16 tests pass); `resolveHost` now tries 1.1.1.1, 8.8.8.8, 9.9.9.9 and then a sibling domain (1.1.1.1 answered NXDOMAIN for the new hostname while 8.8.8.8 resolved it; this had made the deploy smoke check fail with HTTP 0); `spike.json` accepts `smokePath`; README updated. `spikes/package.json` workspaces now list S1, S2, S5, S9 (the S5/S9/S2 `node_modules` symlinks were replaced by a real `npm install`; the `spikes/S9/node_modules` line in `.git/info/exclude` was removed).

## 3. Measurement method (platform vs external)

| Number | Source | Resolution / caveat |
|---|---|---|
| **platform CPU time, wall time** per invocation | **Workers Logs invocation event** (`$workers.cpuTimeMs`, `wallTimeMs`), read through the telemetry query API (`POST /accounts/{id}/workers/observability/telemetry/query`, view `events`, filter `$metadata.service`). **The repo `.env` token already has the read permission; no permission gap.** Events appear 10–40 s after the request; the harness polls until every `rid` is present | **integer milliseconds** (a warm request shows 0 or 1). DO invocations are separate events (`eventType` `jsrpc` or `fetch`, `executionModel: durableObject`, `durableObjectId`), not nested in the Worker's. The Worker event's wall time includes waiting for the DO |
| deploy-reported Startup Time | `cf deploy` output ("Worker Startup Time: N ms") | integer ms, one per deploy |
| **external** TTFB, total, TTFB after TLS | curl `-w` on the laptop, **includes WARP, Access, TCP/TLS, internet path**. "after TLS" = `time_starttransfer − time_appconnect` (Access + Worker) | warm requests cost ~35 ms after TLS (JS control), so subtract that baseline when comparing with the platform wall time |
| memory | **not reported by the platform** (no memory field in the invocation events). Sampled from inside the isolate on request 2: `Module.HEAPU8.byteLength` and `GC.GetTotalMemory(false)` | the JS heap and the rest of the 128 MB isolate are not visible |
| in-Worker clocks | **not used** (S1 §4c: they do not advance during CPU work) | |

Tail events (`cf observability tail`) and `wrangler tail` were not needed. Sequencing: every request is issued by a blocking curl, so there is **never more than one request in flight** (the S5 concurrent-async wedge cannot occur in these runs; no 1101/500/timeouts happened in any measurement run, only in the deliberate "no pump" test of §6.3).

p50/p95 use linear interpolation (R type 7) over the valid runs. With n = 12 per batch (24 pooled) p95 is about the second-largest value, so treat it as an estimate.

## 4. Results

All "platform" columns are ms from Workers Logs; "ext" = external curl. Per-run tables: `node scripts/table.mjs results/<file>.json`. Two independent batches (`…`, `…-b2`, run at different times) were pooled for (a), (b), (c); (b-fetch), the controls and the regional runs are single batches.

### 4.1 (a) Stateless Worker, first request in a fresh version (24 runs, pooled)

| Metric (ms) | min | p50 | p95 | max |
|---|---:|---:|---:|---:|
| **platform CPU** | 38 | **53** | **75.7** | 109 |
| **platform wall** | 38 | 53 | 75.8 | 111 |
| deploy Startup Time (this scenario's 24 deploys) | 14 | 19.5 | 32.6 | 35 |
| ext TTFB | 123 | 170.6 | 224.6 | 305.7 |
| ext TTFB after TLS | 72 | 119 | 169 | 254 |

- Batch 1 (12 runs): CPU p50 64 / p95 91.4; batch 2: CPU p50 42 / p95 66.9. Noise between batches is of the same order as the difference between p50 and p95.
- **Control, same bundle without starting .NET (`/js`, 24 runs):** platform CPU 0 / 0 / max 1, wall 0 / 1; ext TTFB p50 125 / p95 142; ext after TLS p50 71. So the **.NET runtime start costs ≈ 53 ms CPU p50 (≈ 76 ms p95) and ≈ 45–80 ms external; the platform's own cold start of a 3 MB bundle (module load, wasm instantiate for the native module) is not visible in CPU/wall at all** (the compile happens at version upload/startup time: Startup Time 14–44 ms).
- **Warm requests** (requests 2…10 that hit the same isolate, n = 77 + 85): platform CPU p50 0, p95 1 ms (resolution 1 ms), wall p50 0, p95 ≤ 9 ms; ext after TLS p50 34.5 ms. Warm CPU p50 ≤ 5 ms budget: **met** (at the 1 ms resolution).
- Request 2 / request 10 (same isolate only): CPU 0–1 ms; ext after TLS 32 / 36 ms p50.

### 4.2 (b) Durable Object activation, first RPC to a never-used DO name (24 runs, pooled; Worker warm in 22 of 24)

| Metric (ms) | min | p50 | p95 | max |
|---|---:|---:|---:|---:|
| **DO invocation CPU** (the `jsrpc` event of the activation) | 82 | **111.5** | **187.7** | 193 |
| **DO invocation wall** | 93 | 162.5 | 229.9 | 258 |
| Worker invocation wall (includes waiting for the DO) | 313 | 430 | 506 | 512 |
| Worker invocation CPU | 0 | 0 | 1 | 1 |
| ext TTFB | 363 | 540.5 | 689.8 | 761 |
| ext TTFB after TLS | 311 | 487 | 637 | 710 |

- **Control: plain JS DO (no .NET), 12 runs:** DO CPU 0 / 0 / 0, DO wall p50 10.5 / p95 54; **Worker wall p50 254 / p95 375; ext TTFB p50 349 / p95 490.** So of the ~430 ms the Worker waits, **≈ 240 ms is the platform's DO creation/placement before the DO's own invocation starts, independent of .NET**; the .NET runtime then adds ≈ 100 ms CPU (p50) and ≈ 150 ms of invocation wall; the part of the Worker-observed wall that is neither platform nor DO invocation is the same for both.
- `fetch()` instead of RPC (12 runs, one batch): DO CPU p50 99.5 / p95 191; DO wall 145.5 / 232; Worker wall 368 / 507; ext TTFB 483 / 619. No meaningful difference between RPC and fetch.
- The DO's own isolate was always a different isolate from the Worker's. In all 24 pooled runs and all 12 fetch runs the activation ran in a **fresh isolate** (`isolateRequest` = 1); the two exceptions seen elsewhere are in §4.6.
- Warm DO calls (2nd… call on the same instance): DO CPU p50 0, p95 1.25 ms; DO wall p50 ≈ 5 ms.
- DO CPU varies 2× between batches (batch 1 p50 101.5, batch 2 p50 165.5), without a code change; with n = 12 per batch I cannot tell time-of-day or machine effects from chance.
- **Different region of DO (hint `apac`, KIX/NRT/HKG/SIN/ICN; 9 valid runs):** DO CPU p50 76 / p95 138 (lower), DO wall p50 300 / p95 377, Worker wall p50 731 / p95 837, ext TTFB p50 826 / p95 1004. The extra wall time is the distance from this laptop/Worker (AMS) to Asia, not .NET.

### 4.3 (c) Worker → DO chain, both cold: fresh version + fresh DO name (24 runs, pooled)

| Metric (ms) | min | p50 | p95 | max |
|---|---:|---:|---:|---:|
| Worker invocation CPU (starts .NET for hello) | 37 | 48 | 73.9 | 88 |
| DO invocation CPU | 51 | 107 | 272.6 | 291 |
| **sum CPU (Worker + DO)** | 89 | **168.5** | **333.3** | 379 |
| **Worker invocation wall (includes the DO call)** | 319 | **428** | **640** | 665 |
| DO invocation wall | 68 | 132 | 306.9 | 309 |
| ext TTFB | 448 | 558 | 889 | **2206** |
| ext TTFB after TLS | 391 | 506 | 834 | 1598 |

- Batch 1 had the two worst runs (DO CPU 276 and 291, one external 2.2 s TTFB), batch 2 was calm (sum CPU p95 226). Batch 1: 2 of 12 runs had the DO still running the previous version (Worker new version, DO `scriptVersion` older); both are real cold starts and are kept.
- Wall budget comparison uses the Worker invocation wall (the only platform number covering the whole chain), and the external TTFB as the upper view.
- The two cold starts are sequential as the spec assumes: Worker CPU (48) + DO CPU (107) = 155 ≈ the measured sum (168.5).

### 4.4 Second region (single batch each, n = 10; Worker placed in IAD)

| Scenario | Metric | p50 | p95 | max |
|---|---|---:|---:|---:|
| (a) hello | platform CPU | **221** | **344** | 382 |
| | platform wall | 225 | 367 | 411 |
| | ext TTFB | 510 | 681 | 743 |
| (b) DO (9 valid) | DO CPU | 103 | 201 | 219 |
| | DO wall | 116 | 235 | 256 |
| | Worker wall | 274 | 394 | 403 |
| (c) chain | Worker CPU | 126 | 243 | 252 |
| | DO CPU | 101 | 108 | 111 |
| | sum CPU | 225.5 | 340 | 346 |
| | Worker wall | 459 | 563 | 578 |

The **IAD Worker's cold CPU was 3–4× the Amsterdam figure** (hello p50 221 vs 53; chain Worker 126 vs 48), while DOs were comparable. Cause not investigated (a different machine generation or placement-specific, a single batch, cannot be separated). The external numbers also include the ocean crossing. So hello cold CPU is not a constant; budgets must hold in the slowest region, and "≥ 2 regions" was worth doing.

### 4.5 Memory high-water

Platform memory is **not reported** in invocation events. Sampled in the isolate on request 2 (after .NET init and one call): **WebAssembly linear memory 33,554,432 B (32 MiB, the initial size; no growth), managed heap 4.20 MB (`GC.GetTotalMemory`)**, identical in every run of (a), (b) (DO isolate) and (c) (Worker and DO isolate each). The JS heap and the rest of the isolate are not observable from inside; S8 owns the 128 MB analysis. Budget "≤ 64 MiB hello" is not contradicted (32 MiB wasm + small managed heap + JS), not proven either.

### 4.6 Isolate behaviour seen (input to DEC-41)

- **Sequential requests fan out to new isolates**, for plain JS as well: of requests 2…10 in a run (all sequential, one at a time), **37 % (hello, 79/216), 43 % (JS control, 92/216), 48 % (chain Worker, 103/216) went to a brand-new isolate of the same version** and ran cold again; in Placement `IAD` 78–81 %. These extra cold starts cost the same as a first request: hello CPU p50 63 / p95 74 (n = 79), chain Worker 60 / 77 (n = 103). So **a stateless Worker pays a cold start on roughly 4 in 10 sequential requests from one client, not only after a deploy.** (A Worker that is hit continuously by a client keeps going to the same isolate in the `/do` runs: only 5 % new isolates.)
- **DO instances: separate isolates, usually.** Every DO activation in the default runs had `isolateRequest` = 1 (own fresh isolate), different from the Worker's. **Exception, 2 of 102 DO activations (hint-apac run 10 and `cfnet-s2-use` run 10): the new DO instance was placed in an isolate that already ran another instance of the same class**; the C# static counter returned 2 on a "first" call (state shared across instances) and the activation cost 0 ms CPU (no new .NET start). So DEC-41's "assume not shared" is the right *cost* assumption, but **sharing happens, and static state must never be used for per-instance data** (it was already planned that way).

## 5. Deviations and data-quality notes

1. Only one vantage point (this laptop, behind WARP/Access). The second region is Worker placement in `IAD` plus DO location hints, not a second client; external numbers in both come from Manchester.
2. **Version lag after deploy:** in the very first `do` batch (since overwritten by the final batches) one run was answered by the previous Worker version; the digest now compares the event's `scriptVersion` with the deploy-reported Version ID and excludes mismatching runs (hello/do), keeps the chain run when only the DO lags.
3. One `cf deploy` of the chain batch 2 was killed (exit 143) mid-run; the batch was re-run. S5 had been killing `workerd` processes by name around that time; no local `cf dev` measurement is part of the results (a single early local smoke test only), so nothing needed re-running for that reason.
4. Numbers have integer-ms resolution; warm CPU 0 means < 1 ms.
5. Not done, as agreed: partial-eager/loader patch, JIT vs AOT, ICU, Orders skeleton, Free-plan CPU enforcement test.

## 6. Exit criteria and the pump question

### 6.1 Exit criteria (chunk A)

| Criterion | Status | Evidence |
|---|---|---|
| p95 over ≥ 10 runs for all three scenarios | **done** (24, 24, 24 runs; 12 + 10 + 10 in the second region) | §4 |
| in ≥ 2 regions | **done with caveats**: two Worker/DO regions (AMS/LHR default; IAD/EWR placement; DO also in Asia by hint), **one client vantage** | §4.4, §1 |
| Lazy within DEC-37/41 budgets or recalibrated | **within in both regions** (default region with wide margin; IAD hello CPU p95 344 vs 400, thin margin); budgets recalibrated in §7 | §4, §7 |
| Eager decision recorded | restated as **reject**, provisional until chunk B | §7 |
| Startup gates tightened per measurement | **recommended** (§7); not applied (specs under another change) | §3, §7 |
| Plan implication restated with data | **Free (10 ms CPU) not viable under Lazy** (cold CPU 38–382 ms); Paid baseline stands | §7 |

### 6.2 Budgets vs measurements (default region; pooled)

| Budget (§5.2) | Limit | Measured p50 / p95 | Verdict |
|---|---|---|---|
| Hello cold CPU | ≤ 400 | 53 / 76 | pass (IAD: 221 / 344, pass at p95, thin margin) |
| Hello cold wall | ≤ 600 (fail 900) | platform 53 / 76; ext TTFB 171 / 225 | pass |
| DO activation CPU | ≤ 450 | 111.5 / 188 | pass |
| DO activation wall | ≤ 650 (fail 1000) | DO invocation 163 / 230; **Worker-observed 430 / 506**; ext TTFB 540 / 690 | pass on platform numbers; external p95 (690) is just above 650 because it includes WARP/Access/internet (warm baseline 35–50 ms) |
| Chain CPU (sum) | ≤ 850 | 168.5 / 333 | pass |
| Chain wall | ≤ 1,250 (fail 1,900) | Worker-observed 428 / 640; ext TTFB 558 / 889 (one outlier 2206) | pass; the outlier exceeds the fail line once in 24 (external) |
| Startup Time gate | ≤ 450 (fail 700) | 14–36 ms over the 72 serving deploys of (a), js and (c): p50 19, p95 35 | far below |
| Warm CPU p50 | ≤ 5 | 0 (< 1 ms) | pass |
| Memory high-water (hello) | ≤ 64 MiB | wasm 32 MiB + managed 4.2 MB (JS heap not visible) | not contradicted |

### 6.3 Does a DO need the timer pump? (S1 proposal 4, "verify in S2")

Test: n = 6 sequential `Task.Delay(10)` async C# calls; the call that hangs is detected by a timeout.

| Entry point | pump | Result |
|---|---|---|
| Worker `fetch`, each call its own HTTP request (`/async`) | **none** | **fails**: 1st call answers, 2nd returns error 1101 ("Worker threw / code had hung"), in 2 of 2 runs (reproduces S1 §4a) |
| Worker `fetch` | `ctx.waitUntil(setTimeout 0)` (S1) | 6/6, 2 of 2 runs |
| Worker `fetch` | `await setTimeout 0` before return | 6/6 |
| **DO RPC method**, 6 calls in a loop inside one Worker request, and 6 separate HTTP requests (`--sep`) | **none**, `waitUntil`, `await`: all three | **6/6 in every combination** (3 pump kinds × RPC and `fetch` × loop and separate × 2 runs = 24 runs) |

So **DO RPC and DO `fetch` methods did not need the pump in these tests** (sequential calls; the DO keeps its own context alive across invocations, timers pending at the end of one call fire later). The host shim should keep the pump in the Worker `fetch` entry only, and WT-ASYNC-SEQ should still run per entry kind (alarm, queue, scheduled, Workflow untested here). **Concurrency is a separate failure mode** (S5: overlapping async requests on one isolate wedge the runtime even with the pump): not tested here, requests were strictly sequential. During the warm runs (≥ 10 sequential requests per run, about 1,600 requests in total) I saw **no hangs, 1101s or timeouts** apart from the deliberate no-pump test.

## 7. Decisions affected and recommendations

| ID | Recommendation | Evidence |
|---|---|---|
| **DEC-15** (Lazy / Eager) | **Keep Lazy; Eager stays rejected** (S1: impossible with the stock loader). With S2's data Eager would at best move ≈ 53 ms p50 / 76 ms p95 of CPU (hello) from the first request into startup, which cannot be done anyway (init needs `setTimeout`). Partial-eager remains a chunk B question: the wasm instance step is part of the 14–36 ms Startup Time already, and the cold CPU is dominated by runtime init, which is not reachable from global scope. | §4.1, S1 §4c |
| **DEC-37** (cold budgets) | **Keep the provisional hello budget 400 ms CPU / 600 ms wall (fail 900).** It holds at p95 in both regions measured (AMS 76 / 76 ms, IAD 344 / 367 ms), but IAD leaves only 14 % CPU margin; measured p95 × 1.5 would be 114 ms (AMS) or 516 ms (IAD), so a tighter number is only justified after more regions are measured. Record the measured p50/p95 per region in PT-COLD. | §4.1, §4.4 |
| **DEC-41** (isolates, DO activation, chain) | **Confirmed with refinements.** Budgets recalibrated: DO activation CPU ≤ 300 ms (188 × 1.5 = 282), wall (Worker-observed) ≤ 760 ms (506 × 1.5); chain CPU ≤ 500 ms (333 × 1.5), chain wall ≤ 960 ms (Worker-observed 640 × 1.5), external fail line unchanged. Keep the 1,000 / 1,900 fail lines (the one 2.2 s external outlier exceeded the chain fail line). **New facts to record:** (1) ≈ 240 ms of DO activation wall is platform overhead independent of .NET (plain JS DO), so the .NET part of the DO activation is ≈ 100–190 ms CPU; (2) DO instances occasionally (2/102) share an isolate and its C# statics; (3) Workers get new isolates on ≈ 40 % of sequential requests, so cold starts are not rare events after a deploy. | §4.2–§4.3, §4.6 |
| **§5.2 startup gate** | **Tighten: ≤ 60 ms warn (p95 35 × 1.5 ≈ 53), fail at 120 ms** (observed max 36 over 72 deploys; an earlier, overwritten chain batch had one 58; S1 saw up to 47 on non-serving variants). The old 450/700 gates would never fire. Label stays "module parse + global scope under Lazy". | 72 deploys: 14–36 ms |
| **Plan implication** | **Free plan (10 ms CPU) not viable under Lazy**: even the best cold request used 38 ms CPU. **Paid baseline (DEC-16) stands.** Under Eager Free "might" be viable is moot because Eager is rejected. | §4.1 |
| DEC-43 (no snapshots) | unchanged; measured costs (≈ 50 ms hello, ≈ 100–190 ms DO) are moderate enough that the lack of snapshots does not make the POC unusable in these regions. | |

## 8. Open issues

1. **Single client vantage and single time window.** All external numbers come from one laptop behind WARP/Access, in one evening, two batches per main scenario (chain batch 1 vs 2 differ 1.5× at p95). More regions and times would be needed to set PT-COLD thresholds with confidence.
2. **IAD cold CPU 3–4× AMS** (single batch, n = 10): cause unknown (placement-specific? hardware?). Should be repeated with `aws:eu-west-1` and `gcp:us-central1` or on different days.
3. **Platform resolution is 1 ms integers**; warm "0 ms" says only < 1 ms. Memory is not reported by the platform; JS heap unmeasured (S8).
4. **Concurrency wedge (S5)** is out of scope here and was avoided by design; any PT-COLD run that overlaps requests on one isolate will fail for that reason, not because of cold start.
5. **DO sharing of isolates** (2/102) was observed, not explained; whether it depends on region/hint, load, or class is unknown. Static state in C# is shared in that case.
6. **Hibernation/eviction wake-up of an existing DO** (not a fresh name) was not measured; the same .NET start should apply, untested.
7. **Follow-up for `spike teardown`** (S5): Queues, Workflows and queue consumers are not cleaned up (`cf workers delete` fails with 10064 while a queue consumer exists). Not implemented.
8. cf 1.0.0-rc.5: `bindings.durableObject({ exportName })` **requires `worker`** (config validation error `expected string, received undefined`), although the spec sketch and docs say it defaults to the Worker; and `cf deploy` always creates a new version even if nothing changed (useful here, needed for "fresh version" runs).

## 9. Proposed spec changes (not applied; specs 00–03 are under another change)

1. **§5.2 cold tables:** add measured values (§6.2) and the regional spread; keep the 400/600 hello budget; recalibrate DO activation (CPU 300, wall 760) and chain (CPU 500, wall 960) as in §7; state that **wall time for the DO scenarios is measured as the Worker invocation's wall time** (it includes ~240 ms of platform DO activation) plus the DO invocation's own CPU/wall.
2. **§5.2 startup gate:** tighten to ≤ 60 ms warn / 120 ms fail (§7).
3. **PT-COLD / PT-COLD-DO / PT-COLD-CHAIN measurement text:** read CPU/wall from Workers Logs through the telemetry query API (`$workers.cpuTimeMs`, `wallTimeMs`; DO invocations are separate `jsrpc`/`fetch` events matched by `durableObjectId`); events appear 10–40 s late, so poll; verify `scriptVersion` equals the deployed version; exclude runs whose isolate was not fresh; use a fresh DO name per run. Integer-ms resolution.
4. **§3.5/§3.7, DEC-41:** add the ≈ 240 ms platform DO activation overhead (independent of runtime), the 2/102 shared-isolate observation (statics shared), and that stateless Workers get a new isolate on ≈ 40 % of sequential requests.
5. **S1 proposal 4 (pump):** scope the requirement: **required in the Worker `fetch` entry; not needed in DO RPC and DO `fetch` methods** (verified for sequential calls); alarm/queue/scheduled/Workflow still to verify; concurrency is a separate defect (S5).
6. **§12.2 / DEC-43 plan implication text:** Free plan not viable (cold CPU ≥ 38 ms vs 10 ms); data for Paid.
7. **§6.2 config sketch:** `bindings.durableObject({ worker, exportName })`: `worker` is required in cf 1.0.0-rc.5.
8. **Harness (§4.1 repo layout/notes):** `lib/measure.mjs`; `spike.json.smokePath`; the resolver order 1.1.1.1 → 8.8.8.8 → 9.9.9.9.

## 10. Outline of chunk B

1. **Partial-eager with a loader patch** (S1's precondition): drive `create()` up to the point that needs a timer and measure whether wasm instantiate or runtime init dominates the 53 ms.
2. **JIT vs AOT** (`RunAOTCompilation`): cold CPU, upload size, startup; needs `wasm-tools`.
3. **ICU vs invariant** startup (S1 measured upload only): +2.3 MB raw; cold CPU and Startup Time.
4. **Orders skeleton** (HTTP + D1 + Counter DO + OrderWorkflow stub): the Orders cold budget (550/800), and a Workflow entry for the pump check.
5. **Eager decision** restated with the above.
6. Repeat the regional runs in more regions/times (IAD anomaly), a wake-up of an existing DO, and a DO under `hint` with `where` verification; extend teardown for queues/workflows (S5's follow-up).

## 11. Teardown and resources

`spike teardown` for `cfnet-s2-use` and then `cfnet-s2` (Worker incl. its DO classes `Counter`, `PlainCounter`, custom domain, Access app, both policies), each verified gone by exact name through complete listings:

```
verify: worker cfnet-s2-use: gone
verify: access app cfnet-s2-use: gone
verify: access policies cfnet-s2-use-admin/-service: gone
verify: custom domain cfnet-s2-use.cfapps.uk: gone
verify: worker cfnet-s2: gone (workers 0 listed over 1 page(s))
verify: access app cfnet-s2: gone (apps 0 listed over 1 page(s))
verify: access policies cfnet-s2-admin/-service: gone (policies 0 listed over 1 page(s))
verify: custom domain cfnet-s2.cfapps.uk: gone (domains 0 listed over 1 page(s))
verify: shared service token cfnet-spikes: present, kept by design
```

No decision entries are written (specs 00–03 are not edited); the decisions affected are in §7 and §9.
