# Spike S8: Heap and GC sizing under 128 MB: result

Status: **complete.** Spec: `02-specification.md` §12.6, DEC-48, DEC-41, US-RT-06, §5.2, TR-12. Code: `spikes/S8/` (kept); raw data: `spikes/S8/results/` (see its README). All `cfnet-s8*` resources were torn down and verified by name (§12).

## 1. Summary

- **`MONO_GC_PARAMS` applies on wasm**, set with `withEnvironmentVariable` or in the boot config (`WasmEnvironmentVariable`). Proof: Mono parses it (an unknown key prints Mono's own warning; `mode=`, `minor=split` and `major=marksweep-conc` abort runtime start), `nursery-size` changes GC counts 4x and linear memory, `max-heap-size` produces a managed `OutOfMemoryException`, and `GC.GetGCMemoryInfo().TotalAvailableMemoryBytes` reads back `max-heap-size` (or the link-time maximum). Only `nursery-size` is a useful sizing knob; `soft-heap-limit`, `default-allowance-ratio`, `evacuation-threshold`, `no-dynamic-nursery` made no measurable difference.
- **Linear memory is 2–3x the live managed heap for object data and 1.4–2x for byte arrays, in 20 % steps that never shrink** (32, 38.4, 46.1, 55.4, 66.5, 79.8, 95.8, 115, 138, 165.6, 198.8, 238.5, 286.2 MiB). Total ratio (linear memory / live managed heap, full GC after every chunk, live 20–60 MB): small objects 2.5–2.7x, D1-like rows 2.3–3.3x, parsed step JSON 2.1–2.7x, byte arrays 1.4–2.1x. The *marginal* slope (extra linear MiB per extra live MiB between 20 and 60 MB live) is lower: 2.5 (small objects), 2.0 (parsed JSON), 1.8 (rows), 1.0 (arrays); the ratio is high because of the fixed 32 MiB start and the 20 % steps. **A live heap of 20 MB plus 1 MiB step churn peaks at 80–96 MiB; 40 MB live passes 138 MiB** (§5).
- **`nursery-size` is the effective GC lever.** The default nursery (4 MiB) gave 66.5 / 95.8 / 165.6 MiB peak linear memory on the step, mixed and live-plus-churn workloads; `nursery-size=2m` gives 46–55 / 79.8 / 138; `1m` gives 46 / 79.8 / 138. Deployed isolates reproduced the local peaks in every cell but two: `2m` step60 (46.1 deployed, 55.4 local) and default-plus-collect live+churn (138 deployed, 115 local) (§8). GC alone does not keep a 40 MB live heap under 128 MiB.
- **`EmccInitialHeapSize` is effective only with the relink** (default build). Without a relink the SDK **fails the build** (`WasmBuildNative is required because EmccInitialHeapSize=…, but WasmBuildNative is already set to 'false'`); it is never silently ignored. A larger initial heap only moves the first step: `init16` starts at 24.1 MiB (the runtime needs more than 16), `init128` at 128 MiB; peaks did not improve. **160 MiB and 192 MiB fail in the deployed isolate: `WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance`, and the isolate stayed dead for every later request probed (6–8: `Runtime module already loaded`)**.
- **`EmccMaximumHeapSize` (link cap) does not turn growth into a reliably catchable OOM.** Linear memory stops exactly at the cap (64/96/112 MiB). Failure then comes in two shapes: allocating large arrays gives a catchable `OutOfMemoryException("Out of memory")`; anything that needs a new GC section (small objects, parsed graphs) gives a **fatal** Mono abort (`Garbage collector could not allocate 16384u bytes of memory for major heap section.`, `sgen-gc.c:3950`) and `ExitStatus: Program terminated with exit(1)`. The same fatal shape comes from `max-heap-size` for small objects.
- **A dead .NET runtime is permanent for its isolate, and nothing short of ending the isolate recovers it** (deployed, §6). After the fatal abort, a Worker isolate answered 500 `ExitStatus` to **76 of 76 sequential probes over 318 s** (1 s, 10 s and 30 s gaps; same isolate id throughout; no platform recycle). The `/reinit` attempt (drop the runtime promise, call `dotnet.create()` again) fails with the same `ExitStatus`. Recovery that worked: end the isolate with the JS-only `/suicide` (600 MiB of JS memory: that one request gets 503 `error code: 1102`, the next request is a fresh isolate with a working runtime). In a Durable Object, **`ctx.abort()` does not help**: the instance is reset but the isolate and its module-scope loader state survive, so the next calls still hit the dead runtime (same isolate id, 500 `ExitStatus`); the same JS-memory trick inside the DO does (`Durable Object's isolate exceeded its memory limit and was reset.`, then a fresh isolate, fresh runtime, empty heap).
- **The platform did not enforce 128 MiB of linear memory on this account/colo.** Sequential requests that grew linear memory to 138 and 165.6 MiB were served and the isolate kept; the isolate was **replaced between requests** once linear memory reached 198.8 MiB (every run: 5 replacements in 4 runs, any data shape, managed 78–144 MB). A single request that grew linear memory to 238.5 MiB succeeded (and the isolate was replaced before the next request); a single request growing past that (n = 210 MiB touched) failed with **HTTP 503, `text/plain`, body `error code: 1102`**, platform outcome `exceededMemory`, log message `Worker exceeded memory limit.`. The next request gets a fresh isolate and pays the cold start (about 200 ms against 90–110 ms warm, platform CPU 45 ms instead of 0–1 ms). Single colo (AMS), one day, one account: treat the numbers as an observation, keep 128 MiB as the budget.
- **Durable Objects:** deployed, 12 DO instances landed in 12 distinct isolates (none shared with the Worker's isolate), each with its own linear memory (66.5 MiB after retaining 40 MiB). One idle instance (one observation) was evicted after 75 s and came back with an empty heap on a new isolate. A DO pushed over the limit surfaces to the caller as `Error: Durable Object's isolate exceeded its memory limit and was reset.` (`overloaded=true`); the next call to the same instance gets a fresh isolate. S2 observed 2 of 90 .NET DO activations sharing an isolate; none of S8's 12 instances (plus 2 test names) did. **Locally (`cf dev`) the Worker and every DO instance share one isolate, one .NET runtime, one static dictionary and one linear memory**, so local runs under-report isolation.
- **Recommended defaults:** `MONO_GC_PARAMS=nursery-size=2m`, chosen on memory evidence only (CPU differences between 1m, 2m and the default are within platform noise, §8); leave `EmccInitialHeapSize` at its default (at most 64 MiB if set); no `EmccMaximumHeapSize` by default; offer `CloudflareGcMaxHeapMB` (`max-heap-size`) as an opt-in with the shape caveat; an explicit `GC.Collect()` after a large transient operation lowers the peak by about one step in the deployed runs but is an app-level option, not an SDK default; dead-runtime detection and recovery per entry kind (§9). Relink decision: **the relink stays the default because of `InvariantGlobalization` (S1); S8 adds no further reason**: the heap link flags are optional, and the prebuilt (no-relink) path cannot use them at all.

## 2. Environment

| Item | Value |
|---|---|
| .NET SDK / runtime pack | 11.0.100 / `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` 11.0.0 (SGen GC, `libmonosgen-2.0.a`), Emscripten 6.0.2, `wasm-tools` workload |
| `cf` / Wrangler / workerd | 1.0.0-rc.5 / 4.168.0 / 1.20261123.1 (local) |
| Node | 26.13.1; macOS arm64 |
| Compat | date `2026-11-17`, `no_nodejs_compat`, `no_nodejs_compat_v2`; Workers Logs on |
| Deployed | `cfnet-s8` (default build, limit and DO tests) and `cfnet-s8-v` (variants), custom domains behind Access (DEC-63); colo AMS |
| Build | S1 settings: Release, trimmed (full), `InvariantGlobalization=true`, no Webcil, Mono interpreter (no jiterpreter, no AOT) |

## 3. What was built (`spikes/S8/`)

- `dotnet/Stress.cs`: `Alloc(kind, n, size, retain, bucket)` with kinds `small` (chains of 40–80 byte objects), `large` (byte arrays), `touch` (arrays written end to end), `step` (about 1 MiB of JSON built with `Utf8JsonWriter` and parsed back with `Utf8JsonReader`, optionally retained), `d1` (100-row D1-like result built, serialised, parsed), `text`; `Release`, `Collect`, `Stats` (managed heap, allocated bytes, GC counts, `GC.GetGCMemoryInfo`, `MONO_GC_PARAMS` readback). Managed OOM is caught and reported in the JSON.
- `worker/`: Worker and `Stress` Durable Object over one runtime per isolate. `?gc=` on the request that starts the runtime sets `MONO_GC_PARAMS`; the build can also set a default (`--gc`, host `withEnvironmentVariable`) or write it to the boot config (`--bootgc`). `/stats`, `/alloc`, `/strict-alloc`, `/collect`, `/release`, `/hostlog` (the runtime's console output, readable when the runtime is dead), `/reinit`, `/suicide`, `/do/<name>/<route>`.
- `scripts/`: `build.mjs` (link-flag variants, uses S1's stager unchanged), local drivers `gc-matrix`, `link-matrix`, `oom-matrix`, `live-curve`, `do-local`, `bad-params`, deployed drivers `limit`, `hard-limit`, `onekill`, `survive`, `do-deployed`, `deployed-load`, `cpu-compare`. No file in `shared/`, S1, S2, S3, S5, S9 or S10 was changed; `spikes/package.json` only gained `S8` in `workspaces`.

## 4. Method

- **The platform does not report memory.** The sources are in-isolate (`Module.HEAPU8.byteLength` = linear memory, `GC.GetTotalMemory`, `GC.CollectionCount`, `GC.GetAllocatedBytesForCurrentThread`, `GC.GetGCMemoryInfo`) and platform-side (HTTP status and body, the response `x-isolate` header and module-scope isolate id, Workers Logs `outcome`/message/CPU time per invocation). V8 heap and code size are not visible from inside the isolate.
- Local runs: `cf dev`, one fresh workerd (and so one fresh isolate) per matrix cell, ports 8820–8829. Memory and GC counts are deterministic (deployed runs of the same workload reproduced them in all but two cells, §8, §6); local timings are not used.
- All requests are sequential per isolate; the .NET exports are synchronous (no S10 trigger).
- Platform CPU (`cpuTimeMs`) varies about 2x between runs of identical code on this account (default GC: step 660 ms in one run, 299 ms in another), so CPU is only compared inside one run.

## 5. Matrix

### 5.1 `MONO_GC_PARAMS` x workload, local, peak linear memory in MiB (fresh isolate per cell)

Workloads: `step60` = 60 requests of one transient 1 MiB step (about 10 MB allocated per operation); `d1` = 2000 transient 100-row results; `small` = 2 M transient small objects; `large` = 800 transient 1 MiB arrays; `mixed` = 5 retained steps (about 20 MB live) then 60 transient steps; `live+churn` = about 40 MB retained small objects then 60 transient steps; `smallRet` = 55 MB retained small objects. GC counts in brackets are gen0 / gen2 for `step60`.

| `MONO_GC_PARAMS` | step60 | d1 | small | large | mixed | live+churn | smallRet |
|---|---:|---:|---:|---:|---:|---:|---:|
| (default; nursery 4 MiB) | 66.5 (61/30) | 46.1 | 32 | 46.1 | 95.8 | **165.6** | 138 |
| `nursery-size=256k` | 38.4 | 32 | n/a | n/a | 66.5 | 138 | n/a |
| `nursery-size=512k` | 46.1 | 32 | n/a | n/a | 79.8 | 138 | n/a |
| `nursery-size=1m` | 46.1 (240/119) | 32 | 32 | 32 | 79.8 | 138 | 138 |
| `nursery-size=2m` | 55.4 (122/60) | 32 | 32 | 32 | 79.8 | 138 | 138 |
| `nursery-size=8m` | 95.8 | 66.5 | 32 | 66.5 | 115 | n/a | 138 |
| `nursery-size=16m` | 140.6 | n/a | n/a | n/a | n/a | n/a | n/a |
| `soft-heap-limit=24m` | 55.4 | n/a | n/a | n/a | n/a | n/a | n/a |
| `soft-heap-limit=32m` | 55.4 | 38.4 | 32 | 38.4 | 79.8 | n/a | 138 |
| `soft-heap-limit=64m` | 66.5 | 46.1 | 32 | 46.1 | 95.8 | n/a | 138 |
| `nursery-size=1m,soft-heap-limit=32/48/64m` | 38.4 / 46.1 / 46.1 | 32 | n/a | n/a | 79.8 | 138 | n/a |
| `nursery-size=1m,default-allowance-ratio=1.0/1.5/4` | n/a | n/a | n/a | n/a | 66.5 / 66.5 / 79.8 | 138 | n/a |
| `nursery-size=1m,evacuation-threshold=50` / `no-dynamic-nursery` / `max-heap-size=96m` | n/a | n/a | n/a | n/a | 79.8 | 138 | n/a |
| `mode=throughput`, `mode=pause:30`, `minor=split`, `major=marksweep-conc` | runtime start aborts (`sgen-gc.c:3341/3348/3369`, `mono_wasm_load_runtime () failed`) | | | | | | |
| `bogus=1`, `wbarrier=remset` | Mono warning "Unknown option … Ignoring", no effect | | | | | | |

("n/a" = not run for that cell. Files: `local-gc-matrix.json`, `-refine`, `-screen`, `-gc-params-accepted`.) A smaller nursery means more GCs: 4x for `1m`, 2x for `2m`. `soft-heap-limit` only adds major GCs (step60: 30 → 40 gen2) and moved the peak by one step at most.

**Explicit `GC.Collect()` after each transient step** (local; deployed results differ in one cell, §8): default `step60` 66.5 → 38.4, `mixed` 95.8 → 79.8, `live+churn` 165.6 → 115. With `nursery-size=1m` plus collect: 38.4 / 66.5 / 115.

### 5.2 Link-time variants, local (fresh isolate per cell; GC default)

| Variant | Build | Baseline linear | `GetGCMemoryInfo.TotalAvailableMemoryBytes` | step60 peak | mixed peak | fill large retained | fill small retained | fill step retained |
|---|---|---:|---:|---:|---:|---|---|---|
| default | relink | 32 | 2048 MiB | 66.5 | 95.8 | none to 300 MB managed (linear 343) | none (linear 687) | none (linear 591) |
| `EmccInitialHeapSize` 16 MiB | relink | **24.1** | 2048 | 72.3 | 86.8 | none | none | none |
| 64 MiB | relink | 64 | 2048 | 64 | 92.2 | none | none | none |
| 128 MiB | relink | 128 | 2048 | 128 | 128 | none | none | none |
| `EmccMaximumHeapSize` 64 MiB | relink | 32 | **64** | 64 | **runtime dies at request 8** (`could not allocate 16384u bytes … major heap section`) | **catchable OOM** at 44 MB managed (linear 64) | **fatal** at 19 MB managed (linear 55.4) | catchable OOM at 29.7 MB |
| 96 MiB | relink | 32 | 96 | 66.5 | 95.8 | catchable OOM at 75 MB | **fatal** at 37.6 MB | **fatal** at 42 MB |
| 112 MiB | relink | 32 | 112 | 66.5 | 95.8 | catchable OOM at 91 MB | **fatal** at 42.3 MB | **fatal** at 56.2 MB |
| prebuilt, no relink (`InvariantGlobalization=false`, `WasmBuildNative=false`, ICU) | prebuilt | 32 | 2048 | 66.5 | 95.8 | as default | as default | as default |
| prebuilt + `EmccInitialHeapSize` or `EmccMaximumHeapSize` | **SDK build error** | | | | | | | |
| `MONO_GC_PARAMS` written to the boot config at build time (`nursery-size=1m,soft-heap-limit=48m`) | relink | 32 | 2048 | 46.1 | 79.8 | (GC counts identical to the runtime route: applies) | | |

- The SDK error is `WasmApp.Common.targets(498,5): error : WasmBuildNative is required because EmccInitialHeapSize=16777216, but WasmBuildNative is already set to 'false'` (the same for `EmccMaximumHeapSize`): `results/build-prebuilt-with-heap-flags.log`. So the answer to "does `EmccInitialHeapSize` have any effect without a relink" is: **it cannot be set without one.** The prebuilt runtime's initial linear memory is the same 32 MiB.
- With the cap, linear memory is clamped to the cap exactly; without it, growth continues 20 % per step up to the 2 GiB maximum (a 300 MB managed heap reached 343–687 MiB of linear memory locally).
- `max-heap-size` in `MONO_GC_PARAMS` (managed heap cap), local, base build:

| `max-heap-size` | large retained | small retained | step retained |
|---|---|---|---|
| 64m | catchable OOM at 62 MB managed (linear 95.8); later requests fine after `Release` + `Collect` | **fatal** at 60 MB managed (linear 138): `[MONO] * Assertion at mini-exceptions.c:1748`, `ExitStatus`, runtime dead | catchable OOM at 62.5 MB |
| 96m | catchable OOM at 94 MB | **fatal** at 93.9 MB | catchable OOM at 93.3 MB |

  The managed cap is in managed bytes while linear memory is 1.5–2.5x larger, so `max-heap-size=64m` still lets linear memory reach 96–138 MiB.

### 5.3 Live heap versus linear memory (full GC after every chunk, local; `local-live-curve.json`)

Linear MiB at about this much live managed heap (identical for default and `nursery-size=1m`):

| Live (MB) | small objects | parsed step graphs | D1-like rows | large arrays |
|---:|---:|---:|---:|---:|
| 10 | 32 | 38.4 | 38.4 | 32 |
| 20 | 55.4 | 55.4 | 66.5 | 38.4–46.1 |
| 30 | 79.8 | 79.8 | 79.8 | 55.4 |
| 40 | 115 | 95.8 | 115 | 66.5 |
| 50 | 138 | 115 | 138 | 79.8 |
| 60 | 165.6 | 138 | 165.6 | 95.8 |
| 100 | 238.5 | 198.8 | 238.5 | 138 |

Total linear/live ratio at 20–60 MB live (computed from `local-live-curve.json`): small objects 2.5–2.7x, D1-like rows 2.3–3.3x, parsed JSON steps 2.1–2.7x, byte arrays 1.4–2.1x. Marginal slope between 20 and 60 MB live: 2.5, 1.8, 2.0 and 1.0 respectively. The total ratio is above the marginal slope because linear memory starts at 32 MiB for about 4 MB of live data and grows in 20 % steps.

Linear memory that stays at or under the 95.8 MiB step therefore holds at most about 30–37 MB of live small-object or parsed-JSON data, or about 60 MB of byte arrays.

## 6. Behaviour at the limit (deployed)

| Experiment | Result |
|---|---|
| Sequential 4 MiB retained steps, default build, `large` data, 400 requests (`deployed-limit-base-large.json`) | linear memory grew 32 … 95.8 … 115 … 138 … 165.6 MiB with all requests 200 (managed 140 MB). After the request that grew it to **198.8 MiB** (managed 144 MB) the next request was answered by a **new isolate** (`isolateRequests` = 1, cold). Repeated: isolate replaced at 198.8 MiB each time |
| Same, `touch` (every page written), `small`, `step` data | replaced after reaching 198.8 MiB in every case, at managed 144 / 78.6 / 95.3 MB: the trigger tracks **linear memory**, not the managed heap |
| n = 200 MiB in one request (linear 238.5 MiB) | 200 OK, isolate replaced afterwards (`deployed-hard-limit-base-2.json`) |
| n = 205 MiB in one request (linear 238.5 MiB) | 200 OK, isolate replaced afterwards (`deployed-hard-limit-base.json`) |
| n = 210, 215, 220, 230 (`deployed-hard-limit-base.json`), 240, 300, 400, 500, 600 (`deployed-hard-limit-base-2.json`) MiB in one request; 260 and 280 MiB were run in the first session and are **transcribed from the console, not saved** | **HTTP 503**, `content-type: text/plain; charset=UTF-8`, body `error code: 1102`. No `x-isolate` header (our code did not finish) |
| Workers Logs for the 600 MiB request | `outcome: "exceededMemory"`, level `error`, message `Worker exceeded memory limit.` (a second error event with only that text), CPU 122 ms, wall 122 ms; the `fetch` event itself is present |
| The request after a 1102 | 200, new isolate id, `isolateRequests = 1`: **cold start again** (external 195–217 ms against 85–115 ms warm; platform CPU 45 ms against 0–1 ms) |
| `EmccInitialHeapSize` 128 MiB | isolate instantiates and serves (linear 134,217,728) |
| `EmccInitialHeapSize` 160 / 192 MiB | **`RangeError: WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance`** on the first request, then `Error: Runtime module already loaded` on every later request of that isolate |
| `EmccMaximumHeapSize` 64 MiB, retain small objects (`deployed-dead-runtime-worker.json`) | the 4th allocation request: HTTP 500 `host caught ExitStatus: Program terminated with exit(1)` (our host's text). `/reinit`: 500, same text. **76 probes over 318 s** (60 at 1 s, 12 at 10 s, 4 at 30 s gaps, sequential): every one 500, every one the same isolate id. The earlier run (`deployed-limit-max64-small.json`, 9+ consecutive 500s) agrees |
| Recovery (a), Worker: `/suicide` (JS only, 600 MiB) | 503 `error code: 1102`; the next two requests: new isolate, healthy, `isolateRequests` 1 then 2, linear 32. Risk: bystander requests in flight on that isolate would be lost with it (not tested: sequential-only rule) |
| Recovery (b), Durable Object (`deployed-dead-runtime-do.json`): `ctx.abort()` | the `/abort` call fails with `Error: s8: abort requested`; the next 5 calls to the same instance: 500 `ExitStatus`, **same isolate id as before the abort** (2bbad5ff). `ctx.abort()` resets the object, not the isolate, so the dead runtime stays. `autoabort` (abort when the runtime is detected dead) behaved the same on a second instance |
| Recovery (b'), Durable Object: `/suicide` inside the DO | the call fails with `Durable Object's isolate exceeded its memory limit and was reset.` (`remote=true overloaded=true`); the next calls: new isolate id, `isolateRequests` 1, empty retained set, working runtime (200) |

So the observed deployed limits are: **soft** (isolate replaced between requests) between 165.6 and 198.8 MiB of linear memory; **hard** (request killed, 1102) when one request pushes it past about 238.5–286 MiB; **instantiate-time** reservation limit between 128 and 160 MiB. The documented 128 MiB is not what was enforced for wasm linear memory here; whether the platform counts only touched pages, applies a tolerance, or counts something else was not determinable from the isolate. The budgets below stay at 128 MiB because the platform may enforce the documented value, and the platform's own limit may be tightened.

`EmccMaximumHeapSize` below 128 MiB does **not** produce an `OutOfMemoryException` you can reliably catch: only large-array allocation does (§5.2). The `max-heap-size` GC parameter has the same split. Neither is a substitute for payload caps.

## 7. Durable Object findings

| Check | Result (`deployed-do-base.json`, `local-do-sharing.json`) |
|---|---|
| 12 DO instances (fresh names), each retains 40 MiB (touched) | 12 distinct isolates, none equal to the Worker's isolate; each `isolateRequests` = 1 at first call; each linear memory 66.5 MiB; each `doInstancesInIsolate` lists only itself; first call 450–710 ms (activation plus runtime start) |
| Idle eviction (30 MiB retained, 75 s idle; **one observation**) | next call: new isolate id, empty retained set, linear 32, managed 4 MB (call took 7.4 s once; one sample, not characterised) |
| DO over the limit (600 MiB in one call) | Worker caught: `DO call failed: Error: Durable Object's isolate exceeded its memory limit and was reset. (remote=undefined retryable=undefined overloaded=true)`. The next call to the same name: new isolate, empty heap, working. The Worker's own isolate was unaffected |
| Local `cf dev` (two instances `a`, `b`, each retains 20 MiB) | Worker, `a` and `b` all report the same isolate id; one static dictionary holds both buckets (`{do:a:20, do:b:20}`); linear memory 66.5 MiB is the sum; releasing `a` and collecting lowers the heap for `b` too, linear memory stays 66.5 |

Memory per DO is per activation (its own isolate and linear memory), as DEC-41 assumes. S2 observed 2 of 90 .NET DO activations sharing an isolate (both at run 10 of a batch); S8 saw none in its 12 instances (plus 2 test names). A shared isolate carries the **sum** of both instances (one runtime, shared statics, one linear memory, one limit), as the local run shows. Per-instance state must not live in statics.

## 8. Cost of the recommended GC setting (deployed)

Deployed runs of the same workloads on a fresh isolate each (`deployed-load-*.json`) reproduced the local peaks except two cells: `2m` step60 (46.1 deployed, 55.4 local) and default-plus-collect live+churn (138 deployed, 115 local):

| Workload | default | `nursery-size=1m` | `nursery-size=2m` | `1m` + collect after each step |
|---|---:|---:|---:|---:|
| step60 | 66.5 | 46.1 | 46.1 | 32 |
| d1 | 46.1 | 32 | n/a | n/a |
| small | 32 | 32 | n/a | n/a |
| large | 46.1 | 32 | 32 | n/a |
| mixed | 95.8 | 79.8 | 79.8 | 66.5 |
| live+churn | 165.6 | 138 | 138 | see below |

All other requests returned 200; no 1102 in any of these runs (the largest isolate was 165.6 MiB, below the observed replacement threshold).

Explicit `GC.Collect()` after each transient step, deployed (`deployed-load-*collect*.json`):

| Workload | default + collect | `1m` + collect |
|---|---:|---:|
| step60 | n/a (local 38.4) | 32 |
| mixed | 79.8 (no collect: 95.8) | 66.5 (second run 66.5; no collect: 79.8) |
| live+churn | 138 (no collect: 165.6; local 115) | first run **138 with one dropped request in 60** (request 21: status 0, empty reply, no response; it was one of the retained-base requests, so that run held less live data and is not a valid cell); **second run 115, no failures** (`deployed-load-rec-collect-2.json`) |

So an explicit collect lowered the deployed peak by one growth step on mixed and live+churn; the local 115 for default+collect was not reproduced deployed (138). One of two `1m`+collect live+churn runs had a dropped request, cause unknown (curl exit status was not recorded).

Platform CPU per request (median, Workers Logs, 40 warm requests per shape; `deployed-cpu-*.json`). Runs are separated in time and differ by up to 2x for identical code, so only the pairs inside one worker are comparable:

| Worker (run) | GC setting | step (1 MiB) | d1 (20 rows x 100) | small (20 k chains) |
|---|---|---:|---:|---:|
| `cfnet-s8-v`, run 1 | default | 299 ms | 116.5 | 76.5 |
| `cfnet-s8-v`, run 2 | `nursery-size=1m` | 404 | 148 | 121 |
| `cfnet-s8-v`, run 3 | `nursery-size=2m` | 405 | 149 | 121 |
| `cfnet-s8`, other run | default | 660 | 242 | 117 |
| `cfnet-s8-v`, other run | `nursery-size=1m` | 716 | 281 | 144 |

**The CPU differences are within platform noise.** The `1m` and `2m` medians are identical in the same worker (404/405, 148/149, 121/121 ms). The default-GC runs differ from the `1m`/`2m` runs by 10–60 %, but identical code differed by 2x between runs of two workers (default GC: 299 ms in one run, 660 ms in another), so the sample cannot separate a nursery effect from noise. CPU is therefore **not** used to choose a nursery size. A `large` shape (8 x 1 MiB arrays per request) cost 38 ms CPU at `1m` in one run and 1 ms in another; not reproduced, so not claimed.

## 9. Recommended defaults

| Setting | Default | Evidence |
|---|---|---|
| `MONO_GC_PARAMS` | **`nursery-size=2m`** (via a nursery property, passed with `withEnvironmentVariable`) | **Chosen on memory evidence only**: it cuts the step/mixed/large peaks by one to two growth steps against the 4 MiB default (§5.1, §8), and `1m` gives the same peaks on the heavy workloads with 2x the GC count of `2m`, so `2m` is the larger nursery that still captures the gain. CPU differences between default, `1m` and `2m` are within noise (§8) and played no part |
| `soft-heap-limit` | **unset** | No measurable benefit; extra major GCs |
| `max-heap-size` | unset; opt-in `CloudflareGcMaxHeapMB` | Catchable OOM for arrays and parsed graphs, **fatal** for small-object growth; managed MB, not linear. Not a safety net |
| `EmccInitialHeapSize` | default (32 MiB); `CloudflareHeapInitialMB` allowed **1–64** | Only shifts the first growth step and needs the relink. The only deployed evidence for large values is: 128 MiB instantiates and serves (no growth tested), 160 MiB and more kill the isolate at instantiate (§6). A value of 128 leaves no headroom for growth below the failing size, so the maximum is 64 until growth from a large initial heap is tested |
| `EmccMaximumHeapSize` | **unset**; opt-in `CloudflareHeapMaxMB` documented as "turns exhaustion into a dead runtime (not an OOM)" | Fatal GC abort and a poisoned isolate for non-array allocation; platform is gentler than the cap (§6) |
| Explicit `GC.Collect()` | **Not an SDK default.** Documented as an app option after a large transient operation (JSON step output of about 1 MiB) when live data is already 20 MB or more | Deployed: mixed 95.8 → 79.8, live+churn 165.6 → 138 (default nursery); with `1m` live+churn 115 in one run and 138 with a dropped request in the other (§8); local numbers for step60 (38.4 vs 66.5) not repeated deployed with the default nursery. It costs one full GC per call |

Verified under load (the nursery default was verified deployed as `1m` and `2m`; `2m` on step60, mixed, live+churn and large): 60 sequential 1 MiB steps, 2000 D1-like results, 2 M small objects, 800 large arrays, step churn over 20 MB and 40 MB of live data; locally and on deployed isolates (§8). Verified means the peaks above, not that 128 MiB is safe for a 40 MB live heap: it is not (138 MiB).

**§5.2 memory budget calibration** (per isolate, linear memory; V8 heap and code come on top and are not visible). Total linear/live ratio at 20–60 MB live (§5.3): small objects 2.5–2.7x, D1-like rows 2.3–3.3x, parsed JSON 2.1–2.7x, byte arrays 1.4–2.1x; marginal slope 1.0–2.5.

| Budget | Fits? |
|---|---|
| Hello 64 MiB | Yes: 32 MiB at start, 38.4 MiB after a few operations |
| Orders 90 MiB | Yes up to about 20 MB live managed data under 1 MiB step churn (mixed: 79.8 MiB with `2m`). 30 MB live reaches 95.8; 40 MB live passes 128 MiB |
| 128 MiB isolate | The 95.8 MiB step holds about 31–37 MB live of small objects or rows and about 43 MB of parsed JSON (ratios above), or about 60 MB of byte arrays; the next step (115 MiB) is reached at about 42 MB (objects) |

**Payload caps.** `CloudflareMaxBodyBytes` (1 MiB for Workflow step outputs) is **sufficient for transient cost**: a 1 MiB JSON operation allocates about 10 MB in this harness and about 14–20 MB in S9, which the nursery and GC absorb (peak 46–55 MiB). Caps do not help retained growth; the SDK should expose retained-state size as a user budget (about 20 MB live per isolate) and document the linear multiplier (2–3x for object data, 1.4–2x for byte arrays).

**Dead-runtime handling (new requirement, evidence in §6).** A runtime exit (fatal GC abort, failed instantiate) is permanent for the isolate: no re-init in the same isolate, and the platform did not recycle the isolate in 318 s of sequential probing (76 of 76 probes failed). Recommended SDK behaviour per entry kind:

| Entry kind | Detect | Recover | Status |
|---|---|---|---|
| Worker `fetch` | the host's catch sees `ExitStatus` (error text `Program terminated with exit(1)`) or `Runtime module already loaded`; set a module-scope "poisoned" flag so later requests fail fast without touching the runtime | answer the failing request with a structured 500 (new catalogue entry), then end the isolate after the response with the JS-memory allocation (`ctx.waitUntil`), so the next request is a fresh isolate with a working runtime; **risk:** any other request in flight on that isolate fails with 1102 (not tested here; S10 and the sequential-only rule). Without a recycle every later request on that isolate returns 500 | recovery proven (§6 (a)); bystander effect untested |
| Durable Object | same detection inside the DO method | `ctx.abort()` is **not** sufficient (the isolate and the loader state survive; §6 (b)). The same JS-memory trick inside the DO resets the isolate (`Durable Object's isolate exceeded its memory limit and was reset.`), after which the next call has a fresh isolate, fresh runtime and an empty heap; durable state in storage is unaffected (not tested with storage) | recovery proven (§6 (b')) |
| Workflow entrypoint | not tested; runs in a Worker isolate, so expect the Worker row | | untested |

The deliberate memory allocation is a hack that relies on the platform's limit enforcement. If the platform later exposes a supported way to retire an isolate, use that instead. The SDK should also keep `/reinit`-style retries out of the host: they fail.

## 10. Exit criteria

| Criterion | Status | Evidence |
|---|---|---|
| Recommended defaults documented and verified under load | **Met (with caveat)** | §9; deployed and local runs §8. The caveat: GC settings alone do not keep a 40 MB live heap under 128 MiB |
| Behaviour at the limit documented | **Met** | §6: 503 `error code: 1102`, `exceededMemory`, `Worker exceeded memory limit.`, fresh isolate and cold start on the next request; DO message; soft/hard thresholds observed above the documented 128 MiB |
| Relink decision recorded | **Met** | §1, §12 DEC-48: relink stays default (InvariantGlobalization); heap flags need it, prebuilt path errors |
| `MONO_GC_PARAMS` proven to apply | Met | §1, §5.1 |
| Per-DO behaviour | Met (deployed shared isolate not observed in S8; S2 observed 2 of 90) | §7 |
| Matrix cell has an outcome | Met; cells marked n/a in §5.1 were not run (workload not informative for that setting) | `results/` |

## 11. Deviations from the spec and plan

- Planned: a Mono log readback. Actual: Mono's console text is captured (`/hostlog`) and `GetGCMemoryInfo.TotalAvailableMemoryBytes` reads back `max-heap-size`/link max; no separate Mono debug log needed.
- Planned: ICU/prebuilt build with `EmccInitialHeapSize`. Actual: the SDK rejects it at build time, so there is no runtime comparison; the error is the evidence.
- Planned: the `EmccMaximumHeapSize` cap should give a catchable OOM. Actual: only for arrays (§6); the cap case for `large` data on the deployed `cfnet-s8-v` ran on an already-poisoned isolate (not an independent run); the independent evidence is local.
- Planned limit: 128 MB. Observed deployed limits are higher (§6); the 128 MiB budget is kept.
- Fix round 1: the poisoned-isolate evidence was extended from 9+ requests over seconds to 76 probes over 318 s, and recovery by Worker and DO was tested (§6). The first run of the DO part reported the Worker's isolate id for DO text responses (`deployed-dead-runtime-worker.json`, its `do_part` is superseded by `deployed-dead-runtime-do.json`).
- Timer pump (DEC-65) and DO shape follow S1/S2; `x-isolate` header and `/suicide` were added by this spike.

## 12. DEC-48, US-RT-06 and teardown

- **DEC-48:** the relink/prerequisite part stays Settled. Heap values become: GC `nursery-size=2m` (chosen on memory evidence; CPU effect not established), initial heap default, maximum heap unset (opt-in), `CloudflareHeapInitialMB` ≤ 64. "`MONO_GC_PARAMS` stays the primary control" holds: it applies and `nursery-size` is the only effective key.
- **US-RT-06 (§6.8):** met for the leak/plateau part (S1) and now for sizing: peaks and budgets above. A live heap above about 30 MB cannot be promised under 128 MiB.
- **Teardown:** `cfnet-s8` and `cfnet-s8-v` deleted with `npx spike teardown`; `verify` for both reports Worker, Access application, policies and custom domain gone by name; the shared service token remains by design (`results/teardown-cfnet-s8.log`, `-v.log`); after the fix-round re-run `cfnet-s8-v` was torn down again and both names verified gone (`results/teardown-cfnet-s8-v-round2.log`). DO classes went with the Workers.

## 13. Open issues

1. The platform did not enforce 128 MiB of linear memory; one account, one colo, one day. Re-run `limit.mjs` before relying on the headroom; keep 128 MiB as the design budget.
2. Platform CPU noise (2x) hides any CPU cost of `nursery-size`; the choice rests on memory only. Repeat `cpu-compare.mjs` alternating builds within one session if CPU matters.
3. A fatal runtime exit poisons the isolate for good (76 of 76 probes over 318 s). Recovery by the JS-memory trick works for Worker and DO; `ctx.abort()` does not. The trick is a hack; a supported isolate-retire API was not found. Workflow entrypoints and DO storage interplay were not tested.
4. Bystander requests: overlapping requests on an isolate that gets replaced or killed (1102) may fail as well; not tested (sequential-only rule and S10).
5. V8 heap and JS-side memory are not visible; the share of the 128 MiB they consume was not measured.
6. A shared DO isolate was not observed in S8's deployed runs (S2 saw 2 of 90); only the local sharing run shows the consequences.
8. One of two deployed `1m` + collect live+churn runs had a dropped request (status 0); cause not recorded.
7. `mode=`, `minor=split` and `major=marksweep-conc` abort runtime start on wasm; the SDK property must validate or whitelist GC keys.

## 14. Proposed spec changes (not applied; specs 00–03 are under another change)

1. **§6.8 / §12.0.1 / DEC-48:** record that `MONO_GC_PARAMS` applies on wasm (runtime and boot config), only `nursery-size` is a useful key, and `mode=`, `minor=split`, `major=marksweep-conc` abort start; default `nursery-size=2m`.
2. **§6.8 / §12.0.1 heap properties:** `EmccInitialHeapSize`/`EmccMaximumHeapSize` need the relink and the SDK fails the build without it; values above 128 MiB initial heap fail at instantiate in a deployed isolate; the maximum is a cap that yields a fatal abort, not a catchable OOM, except for array allocations.
3. **§5.2 memory budgets:** replace "per isolate" with per-isolate **linear** memory in 20 % steps; linear memory is about 2–3x the live managed heap for object data and 1.4–2x for byte arrays (marginal slope 1–2.5); Orders ≤ 90 MiB means ≤ about 20 MB live data under step churn.
4. **§6.8 / TR-12:** add the observed limit behaviour (503 `error code: 1102`, `exceededMemory`, "Worker exceeded memory limit.", DO message, fresh isolate and cold start next request), and the observation that this account tolerated linear memory up to 165.6 MiB.
5. **New requirement (host):** detect a dead runtime (`ExitStatus`, `Runtime module already loaded`), fail fast with a catalogue error, and end the isolate (JS-memory allocation after the response) for Worker and DO entries; `ctx.abort()` does not recover a DO; bystander impact untested; add to US-RT-06 or §6.10.
6. **§12.0.1 / properties table (rows `CloudflareGcSoftLimitMB` / `CloudflareGcMaxHeapMB` / `CloudflareHeapMaxMB`):** soft-heap-limit unset (no benefit); `CloudflareGcMaxHeapMB` opt-in with the shape caveat; `CloudflareHeapMaxMB` opt-in with "dead runtime" warning; add a nursery property (default 2 MiB); `CloudflareHeapInitialMB` upper bound 64 (128 instantiates and serves, growth from it untested; 160 kills the isolate).
7. **DEC-41 note:** separate isolates in S8 (12 of 12); S2 observed sharing in 2 of 90; per-instance state must not live in statics. Locally all instances and the Worker share one isolate, so local testing under-reports isolation.
8. **§5.2 / payload caps:** `CloudflareMaxBodyBytes` 1 MiB is sufficient for transient cost; add a documented retained-state budget (about 20 MB live per isolate).
9. **Dev workflow:** call out that `cf dev` shares one isolate across the Worker and all DO instances.
