# Spike S8: Heap and GC sizing under 128 MB: result

Status: **complete.** Spec: `02-specification.md` §12.6, DEC-48, DEC-41, US-RT-06, §5.2, TR-12. Code: `spikes/S8/` (kept); raw data: `spikes/S8/results/` (see its README). All `cfnet-s8*` resources were torn down and verified by name (§12).

## 1. Summary

- **`MONO_GC_PARAMS` applies on wasm**, set with `withEnvironmentVariable` or in the boot config (`WasmEnvironmentVariable`). Proof: Mono parses it (an unknown key prints Mono's own warning; `mode=`, `minor=split` and `major=marksweep-conc` abort runtime start), `nursery-size` changes GC counts 4x and linear memory, `max-heap-size` produces a managed `OutOfMemoryException`, and `GC.GetGCMemoryInfo().TotalAvailableMemoryBytes` reads back `max-heap-size` (or the link-time maximum). Only `nursery-size` is a useful sizing knob; `soft-heap-limit`, `default-allowance-ratio`, `evacuation-threshold`, `no-dynamic-nursery` made no measurable difference.
- **Linear memory is 1.2x to 2.4x the live managed heap, in 20 % steps that never shrink** (32, 38.4, 46.1, 55.4, 66.5, 79.8, 95.8, 115, 138, 165.6, 198.8, 238.5, 286.2 MiB). Even with a full GC after every chunk: small-object graphs cost 2.0–2.4 MiB of linear memory per live MiB, parsed JSON graphs about 1.6–2.0, large arrays 1.2–1.4. **A live heap of 20 MB plus 1 MiB step churn peaks at 80–96 MiB; 40 MB live passes 138 MiB** (§5).
- **`nursery-size` is the effective GC lever.** The default nursery (4 MiB) gave 66.5 / 95.8 / 165.6 MiB peak linear memory on the step, mixed and live-plus-churn workloads; `nursery-size=2m` gives 46–55 / 79.8 / 138; `1m` gives 46 / 79.8 / 138. The deployed isolates reproduce the local numbers exactly. GC alone does not keep a 40 MB live heap under 128 MiB.
- **`EmccInitialHeapSize` is effective only with the relink** (default build). Without a relink the SDK **fails the build** (`WasmBuildNative is required because EmccInitialHeapSize=…, but WasmBuildNative is already set to 'false'`); it is never silently ignored. A larger initial heap only moves the first step: `init16` starts at 24.1 MiB (the runtime needs more than 16), `init128` at 128 MiB; peaks did not improve. **160 MiB and 192 MiB fail in the deployed isolate: `WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance`, and the isolate is then permanently dead** (`Runtime module already loaded`).
- **`EmccMaximumHeapSize` (link cap) does not turn growth into a reliably catchable OOM.** Linear memory stops exactly at the cap (64/96/112 MiB). Failure then comes in two shapes: allocating large arrays gives a catchable `OutOfMemoryException("Out of memory")`; anything that needs a new GC section (small objects, parsed graphs) gives a **fatal** Mono abort (`Garbage collector could not allocate 16384u bytes of memory for major heap section.`, `sgen-gc.c:3950`) and `ExitStatus: Program terminated with exit(1)`. **The runtime is then dead for the rest of the isolate's life** (it cannot be re-created in the same isolate), and **the platform does not recycle such an isolate** (9 consecutive 500s over minutes on the same isolate id). A JS-only forced recycle (`/suicide`: allocate 600 MiB of JS memory, error 1102 for that one request) restores service on the next request.
- **The platform did not enforce 128 MiB of linear memory on this account/colo.** Sequential requests that grew linear memory to 138 and 165.6 MiB were served and the isolate kept; the isolate was **replaced between requests** once linear memory reached 198.8 MiB (every run: 5 replacements in 4 runs, any data shape, managed 78–144 MB). A single request that grew linear memory to 238.5 MiB succeeded (and the isolate was replaced before the next request); a single request growing past that (n = 210 MiB touched) failed with **HTTP 503, `text/plain`, body `error code: 1102`**, platform outcome `exceededMemory`, log message `Worker exceeded memory limit.`. The next request gets a fresh isolate and pays the cold start (about 200 ms against 90–110 ms warm, platform CPU 45 ms instead of 0–1 ms). Single colo (AMS), one day, one account: treat the numbers as an observation, keep 128 MiB as the budget.
- **Durable Objects:** deployed, 12 DO instances landed in 12 distinct isolates (none shared with the Worker's isolate), each with its own linear memory (66.5 MiB after retaining 40 MiB). An idle instance was evicted after 75 s and came back with an empty heap on a new isolate. A DO pushed over the limit surfaces to the caller as `Error: Durable Object's isolate exceeded its memory limit and was reset.` (`overloaded=true`); the next call to the same instance gets a fresh isolate. **Locally (`cf dev`) the Worker and every DO instance share one isolate, one .NET runtime, one static dictionary and one linear memory**, so local runs under-report isolation.
- **Recommended defaults:** `MONO_GC_PARAMS=nursery-size=2m`; leave `EmccInitialHeapSize` at its default (and never above 128 MiB; 64 MiB or less in practice); no `EmccMaximumHeapSize` by default; offer `CloudflareGcMaxHeapMB` (`max-heap-size`) as an opt-in with the shape caveat; release-then-collect after large operations; a host-level recovery path for a dead runtime (§9, §13). Relink decision: **the relink stays the default because of `InvariantGlobalization` (S1); S8 adds no further reason**: the heap link flags are optional, and the prebuilt (no-relink) path cannot use them at all.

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
- Local runs: `cf dev`, one fresh workerd (and so one fresh isolate) per matrix cell, ports 8820–8829. Memory and GC counts are deterministic (deployed runs of the same workload reproduced them exactly, §6); local timings are not used.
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

**Explicit `GC.Collect()` after each transient step** (local): default `step60` 66.5 → 38.4, `mixed` 95.8 → 79.8, `live+churn` 165.6 → 115. With `nursery-size=1m` plus collect: 38.4 / 66.5 / 115.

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

Linear memory that stays at or under the 95.8 MiB step therefore holds at most about 30–37 MB of live small-object or parsed-JSON data, or about 60 MB of byte arrays.

## 6. Behaviour at the limit (deployed)

| Experiment | Result |
|---|---|
| Sequential 4 MiB retained steps, default build, `large` data, 400 requests (`deployed-limit-base-large.json`) | linear memory grew 32 … 95.8 … 115 … 138 … 165.6 MiB with all requests 200 (managed 140 MB). After the request that grew it to **198.8 MiB** (managed 144 MB) the next request was answered by a **new isolate** (`isolateRequests` = 1, cold). Repeated: isolate replaced at 198.8 MiB each time |
| Same, `touch` (every page written), `small`, `step` data | replaced after reaching 198.8 MiB in every case, at managed 144 / 78.6 / 95.3 MB: the trigger tracks **linear memory**, not the managed heap |
| One request touching and retaining 200 MiB (linear 250 MB) | 200 OK. The next request: new isolate |
| n = 205 MiB in one request (linear 238.5 MiB) | 200 OK, isolate replaced afterwards |
| n = 210, 215, 220, 230, 240, 260, 280, 300, 400, 500, 600 MiB in one request | **HTTP 503**, `content-type: text/plain; charset=UTF-8`, body `error code: 1102`. No `x-isolate` header (our code did not finish) |
| Workers Logs for the 600 MiB request | `outcome: "exceededMemory"`, level `error`, message `Worker exceeded memory limit.` (a second error event with only that text), CPU 122 ms, wall 122 ms; the `fetch` event itself is present |
| The request after a 1102 | 200, new isolate id, `isolateRequests = 1`: **cold start again** (external 195–217 ms against 85–115 ms warm; platform CPU 45 ms against 0–1 ms) |
| `EmccInitialHeapSize` 128 MiB | isolate instantiates and serves (linear 134,217,728) |
| `EmccInitialHeapSize` 160 / 192 MiB | **`RangeError: WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance`** on the first request, then `Error: Runtime module already loaded` on every later request of that isolate |
| `EmccMaximumHeapSize` 64 MiB, retain small objects | request 4: HTTP 500 `host caught ExitStatus: Program terminated with exit(1)` (our host's text); **every later request on that isolate id also 500**, over several minutes and 9+ requests, no recycle by the platform |
| `/suicide` (JS only, 600 MiB) on a poisoned isolate | 503 `error code: 1102`; the next request: new isolate, healthy (`results/deployed-poison-recovery.log`) |

So the observed deployed limits are: **soft** (isolate replaced between requests) between 165.6 and 198.8 MiB of linear memory; **hard** (request killed, 1102) when one request pushes it past about 238.5–286 MiB; **instantiate-time** reservation limit between 128 and 160 MiB. The documented 128 MiB is not what was enforced for wasm linear memory here; whether the platform counts only touched pages, applies a tolerance, or counts something else was not determinable from the isolate. The budgets below stay at 128 MiB because the platform may enforce the documented value, and the platform's own limit may be tightened.

`EmccMaximumHeapSize` below 128 MiB does **not** produce an `OutOfMemoryException` you can reliably catch: only large-array allocation does (§5.2). The `max-heap-size` GC parameter has the same split. Neither is a substitute for payload caps.

## 7. Durable Object findings

| Check | Result (`deployed-do-base.json`, `local-do-sharing.json`) |
|---|---|
| 12 DO instances (fresh names), each retains 40 MiB (touched) | 12 distinct isolates, none equal to the Worker's isolate; each `isolateRequests` = 1 at first call; each linear memory 66.5 MiB; each `doInstancesInIsolate` lists only itself; first call 450–710 ms (activation plus runtime start) |
| Idle eviction (30 MiB retained, 75 s idle) | next call: new isolate id, empty retained set, linear 32, managed 4 MB (call took 7.4 s once; one sample, not characterised) |
| DO over the limit (600 MiB in one call) | Worker caught: `DO call failed: Error: Durable Object's isolate exceeded its memory limit and was reset. (remote=undefined retryable=undefined overloaded=true)`. The next call to the same name: new isolate, empty heap, working. The Worker's own isolate was unaffected |
| Local `cf dev` (two instances `a`, `b`, each retains 20 MiB) | Worker, `a` and `b` all report the same isolate id; one static dictionary holds both buckets (`{do:a:20, do:b:20}`); linear memory 66.5 MiB is the sum; releasing `a` and collecting lowers the heap for `b` too, linear memory stays 66.5 |

Memory per DO is per activation (its own isolate and linear memory), as DEC-41 assumes. The S2 observation that 2 of 102 instances shared an isolate means a shared isolate carries the **sum** of both instances (one runtime, shared statics, one linear memory, one limit) as the local run shows; this spike did not observe a deployed shared isolate in 13 instances. Static state must not hold per-instance data.

## 8. Cost of the recommended GC setting (deployed)

Deployed runs of the same workloads on a fresh isolate each (`deployed-load-*.json`) reproduced the local peaks exactly:

| Workload | default | `nursery-size=1m` | `nursery-size=2m` | `1m` + collect after each step |
|---|---:|---:|---:|---:|
| step60 | 66.5 | 46.1 | 46.1 | 32 |
| d1 | 46.1 | 32 | n/a | n/a |
| small | 32 | 32 | n/a | n/a |
| large | 46.1 | 32 | 32 | n/a |
| mixed | 95.8 | 79.8 | 79.8 | 66.5 |
| live+churn | 165.6 | 138 | 138 | 138 (115 locally; one request lost its connection, 1 of 60) |

All other requests returned 200; no 1102 in any of these runs (the largest isolate was 165.6 MiB, below the observed replacement threshold).

Platform CPU per request (median, Workers Logs, 40 warm requests per shape; `deployed-cpu-*.json`). Runs are separated in time and differ by up to 2x for identical code, so only the pairs inside one worker are comparable:

| Worker (run) | GC setting | step (1 MiB) | d1 (20 rows x 100) | small (20 k chains) |
|---|---|---:|---:|---:|
| `cfnet-s8-v`, run 1 | default | 299 ms | 116.5 | 76.5 |
| `cfnet-s8-v`, run 2 | `nursery-size=1m` | 404 | 148 | 121 |
| `cfnet-s8-v`, run 3 | `nursery-size=2m` | 405 | 149 | 121 |
| `cfnet-s8`, other run | default | 660 | 242 | 117 |
| `cfnet-s8-v`, other run | `nursery-size=1m` | 716 | 281 | 144 |

A smaller nursery costs roughly 10–60 % more CPU on allocation-heavy loops in these pairs (more GCs: 2x to 4x); that is real but the sample is small and the platform noise is of the same size. A `large` shape (8 x 1 MiB arrays per request) cost 38 ms CPU at `1m` in one run (a GC per large array) and 1 ms in another; not reproduced, so not claimed.

## 9. Recommended defaults

| Setting | Default | Evidence |
|---|---|---|
| `MONO_GC_PARAMS` | **`nursery-size=2m`** (via `CloudflareGcNurseryKB`-style property, passed with `withEnvironmentVariable`) | Cuts the step/mixed/large peaks by one to two growth steps against the 4 MiB default (§5.1, §8) at half the GC-count increase and a smaller CPU cost than `1m`; `1m` gives the same peaks on the heavy workloads but 4x the GC count; `256k`/`512k` buy little more |
| `soft-heap-limit` | **unset** | No measurable benefit; extra major GCs |
| `max-heap-size` | unset; opt-in `CloudflareGcMaxHeapMB` | Catchable OOM for arrays and parsed graphs, **fatal** for small-object growth; managed MB, not linear. Not a safety net |
| `EmccInitialHeapSize` | default (32 MiB); `CloudflareHeapInitialMB` allowed **1–128**, build error above 64 unless forced | Only shifts the first growth step; 160 MiB and more kills the isolate at instantiate (§6); needs the relink |
| `EmccMaximumHeapSize` | **unset**; opt-in `CloudflareHeapMaxMB` documented as "turns exhaustion into a dead runtime (not an OOM)" | Fatal GC abort and a poisoned isolate for non-array allocation; platform is gentler than the cap (§6) |
| Large operations | `GC.Collect()` after a large transient operation, and release large retained data before the next | step60 38 vs 66 MiB; live+churn 115 vs 165 MiB (local) |

Verified under load: 60 sequential 1 MiB steps, 2000 D1-like results, 2 M small objects, 800 large arrays, step churn over 20 MB and 40 MB of live data; locally and on deployed isolates (§8). Verified means the peaks above, not that 128 MiB is safe for a 40 MB live heap: it is not (138 MiB).

**§5.2 memory budget calibration** (per isolate, linear memory; V8 heap and code come on top and are not visible):

| Budget | Fits? |
|---|---|
| Hello 64 MiB | Yes: 32 MiB at start, 38.4 MiB after a few operations |
| Orders 90 MiB | Yes up to about 20 MB live managed data under 1 MiB step churn (mixed: 79.8 MiB with `2m`; 66.5 with explicit collect). 30 MB live reaches 95.8; 40 MB live passes 128 MiB |
| 128 MiB isolate | Holds about 30–37 MB live (small objects, parsed JSON) or about 60 MB (byte arrays) before the 115 MiB step |

**Payload caps.** `CloudflareMaxBodyBytes` (1 MiB for Workflow step outputs) is **sufficient for transient cost**: a 1 MiB JSON operation allocates about 10 MB in this harness and about 14–20 MB in S9, which the nursery and GC absorb (peak 46–55 MiB). Caps do not help retained growth; the SDK should expose retained-state size as a user budget (about 20 MB live per isolate) and document the 1.6x–2.4x linear multiplier.

**Dead-runtime handling (new requirement).** A runtime exit (fatal GC abort, failed instantiate) is permanent for the isolate and the platform does not recycle the isolate. The host should detect `ExitStatus` / `Runtime module already loaded`, answer 500, and force a recycle (the JS-memory trick used here, or `ctx.abort()` in a DO); this spike proves the trick works for a Worker and did not test DO `abort`.

## 10. Exit criteria

| Criterion | Status | Evidence |
|---|---|---|
| Recommended defaults documented and verified under load | **Met (with caveat)** | §9; deployed and local runs §8. The caveat: GC settings alone do not keep a 40 MB live heap under 128 MiB |
| Behaviour at the limit documented | **Met** | §6: 503 `error code: 1102`, `exceededMemory`, `Worker exceeded memory limit.`, fresh isolate and cold start on the next request; DO message; soft/hard thresholds observed above the documented 128 MiB |
| Relink decision recorded | **Met** | §1, §12 DEC-48: relink stays default (InvariantGlobalization); heap flags need it, prebuilt path errors |
| `MONO_GC_PARAMS` proven to apply | Met | §1, §5.1 |
| Per-DO behaviour | Met (deployed shared isolate not observed) | §7 |
| Matrix cell has an outcome | Met; cells marked n/a in §5.1 were not run (workload not informative for that setting) | `results/` |

## 11. Deviations from the spec and plan

- Planned: a Mono log readback. Actual: Mono's console text is captured (`/hostlog`) and `GetGCMemoryInfo.TotalAvailableMemoryBytes` reads back `max-heap-size`/link max; no separate Mono debug log needed.
- Planned: ICU/prebuilt build with `EmccInitialHeapSize`. Actual: the SDK rejects it at build time, so there is no runtime comparison; the error is the evidence.
- Planned: the `EmccMaximumHeapSize` cap should give a catchable OOM. Actual: only for arrays (§6); the cap case for `large` data on the deployed `cfnet-s8-v` ran on an already-poisoned isolate (not an independent run); the independent evidence is local.
- Planned limit: 128 MB. Observed deployed limits are higher (§6); the 128 MiB budget is kept.
- Timer pump (DEC-65) and DO shape follow S1/S2; `x-isolate` header and `/suicide` were added by this spike.

## 12. DEC-48, US-RT-06 and teardown

- **DEC-48:** the relink/prerequisite part stays Settled. Heap values become: GC `nursery-size=2m` (provisional to Settled once §8 CPU is repeated), initial heap default, maximum heap unset (opt-in), `CloudflareHeapInitialMB` ≤ 128. "`MONO_GC_PARAMS` stays the primary control" holds: it applies and `nursery-size` is the only effective key.
- **US-RT-06 (§6.8):** met for the leak/plateau part (S1) and now for sizing: peaks and budgets above. A live heap above about 30 MB cannot be promised under 128 MiB.
- **Teardown:** `cfnet-s8` and `cfnet-s8-v` deleted with `npx spike teardown`; `verify` for both reports Worker, Access application, policies and custom domain gone by name; the shared service token remains by design (`results/teardown-cfnet-s8.log`, `-v.log`). DO classes went with the Workers.

## 13. Open issues

1. The platform did not enforce 128 MiB of linear memory; one account, one colo, one day. Re-run `limit.mjs` before relying on the headroom; keep 128 MiB as the design budget.
2. Platform CPU noise (2x) hides the CPU cost of `nursery-size`; repeat `cpu-compare.mjs` alternating builds in one session before fixing 1m versus 2m.
3. A fatal runtime exit poisons the isolate indefinitely. The JS-memory recycle trick is a hack; DO `ctx.abort()` and any supported Worker API were not tested. Needs a design (host, spec §6.8/§6.10).
4. Bystander requests: overlapping requests on an isolate that gets replaced or killed (1102) may fail as well; not tested (sequential-only rule and S10).
5. V8 heap and JS-side memory are not visible; the share of the 128 MiB they consume was not measured.
6. A shared DO isolate was not observed deployed; only the local sharing run shows its consequences.
7. `mode=`, `minor=split` and `major=marksweep-conc` abort runtime start on wasm; the SDK property must validate or whitelist GC keys.

## 14. Proposed spec changes (not applied; specs 00–03 are under another change)

1. **§6.8 / §12.0.1 / DEC-48:** record that `MONO_GC_PARAMS` applies on wasm (runtime and boot config), only `nursery-size` is a useful key, and `mode=`, `minor=split`, `major=marksweep-conc` abort start; default `nursery-size=2m`.
2. **§6.8 / §12.0.1 heap properties:** `EmccInitialHeapSize`/`EmccMaximumHeapSize` need the relink and the SDK fails the build without it; values above 128 MiB initial heap fail at instantiate in a deployed isolate; the maximum is a cap that yields a fatal abort, not a catchable OOM, except for array allocations.
3. **§5.2 memory budgets:** replace "per isolate" with per-isolate **linear** memory in 20 % steps; linear memory is 1.2x–2.4x the live managed heap; Orders ≤ 90 MiB means ≤ about 20 MB live data under step churn.
4. **§6.8 / TR-12:** add the observed limit behaviour (503 `error code: 1102`, `exceededMemory`, "Worker exceeded memory limit.", DO message, fresh isolate and cold start next request), and the observation that this account tolerated linear memory up to 165.6 MiB.
5. **New requirement (host):** detect a dead runtime (`ExitStatus`, `Runtime module already loaded`) and force an isolate recycle; add to US-RT-06 or §6.10 and to the error catalogue.
6. **§12.0.1 / properties table (rows `CloudflareGcSoftLimitMB` / `CloudflareGcMaxHeapMB` / `CloudflareHeapMaxMB`):** soft-heap-limit unset (no benefit); `CloudflareGcMaxHeapMB` opt-in with the shape caveat; `CloudflareHeapMaxMB` opt-in with "dead runtime" warning; add a nursery property (default 2 MiB); `CloudflareHeapInitialMB` upper bound 128.
7. **DEC-41 note:** deployed DO instances got separate isolates (12 of 12); locally all instances and the Worker share one isolate, so local testing under-reports isolation; statics must not hold per-instance data.
8. **§5.2 / payload caps:** `CloudflareMaxBodyBytes` 1 MiB is sufficient for transient cost; add a documented retained-state budget (about 20 MB live per isolate).
9. **Dev workflow:** call out that `cf dev` shares one isolate across the Worker and all DO instances.
