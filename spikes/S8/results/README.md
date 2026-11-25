# S8 measurement results

Raw files cited by `specs/spike-s8-result.md`. Tracked on purpose: small and sanitised (repo paths become `<repo>`, home directory `~`, account id and ANSI colours removed). Build output (`out/`, `dotnet/out/`, `dotnet/obj*/`, `worker/dotnet/`) stays untracked. No tokens or client secrets are in these files. Commands run from `spikes/S8` (`cd spikes && npm install` once); deployed runs need `SPIKE_WORKER=cfnet-s8[-v] npx spike deploy` first.

| Files | What | Regenerate |
|---|---|---|
| `local-gc-matrix.json`, `local-gc-refine.json`, `local-gc-screen.json`, `local-gc-collect-after.json` | local `cf dev` matrix of `MONO_GC_PARAMS` x workload, one fresh isolate per cell: peak linear memory, managed heap, GC counts (`localMs` is noisy) | `node scripts/build.mjs --variant base && node scripts/gc-matrix.mjs [--configs "a;b"] [--workloads ..] [--collect-after] --label X` |
| `local-gc-params-accepted.json` | which `MONO_GC_PARAMS` keys the wasm runtime accepts (Mono's own warning/abort text) | `node scripts/bad-params.mjs` |
| `local-link-matrix.json` | link-time heap variants (`init16/64/128`, `max64/96/112`, ICU prebuilt, boot-config GC): baseline, step60, mixed, fill-until-failure (large / small / step) | `scripts/build-all.sh && node scripts/link-matrix.mjs` |
| `local-oom-*.json` | `max-heap-size` (MONO_GC_PARAMS) versus managed OOM: three retained shapes, follow-up requests | `node scripts/oom-matrix.mjs --label X --gc "max-heap-size=64m"` |
| `local-live-curve.json` | live managed heap after a full GC versus linear memory, four data shapes | `node scripts/live-curve.mjs` |
| `local-do-sharing.json` | two Durable Objects in one local workerd: one isolate, one runtime, one linear memory | `node scripts/do-local.mjs` |
| `build-prebuilt-with-heap-flags.log` | SDK build error when `EmccInitialHeapSize`/`EmccMaximumHeapSize` meet `WasmBuildNative=false` | `node scripts/build.mjs --publish-only --variant icu-init16 --icu --init 16` |
| `deployed-limit-base-*.json`, `deployed-hard-limit-base.json`, `deployed-1102-base-n600.json` | deployed limit behaviour: retain until the platform acts (replacement between requests), single-request bracket of the 1102 threshold, Workers Logs outcome | `scripts/limit.mjs`, `scripts/hard-limit.mjs`, `scripts/onekill.mjs` |
| `deployed-survive-init160/192.json` | `EmccInitialHeapSize` 160/192 MiB: `WebAssembly.instantiate(): Out of memory` in the deployed isolate | `scripts/survive.mjs` |
| `deployed-limit-max64-*.json`, `deployed-poison-recovery.log` | link-time cap 64 MiB deployed: fatal GC abort poisons the isolate; JS-side forced recycle recovers it. (The `large` file ran on the already-poisoned isolate, so it is not an independent case.) | `scripts/limit.mjs`, `/suicide` route |
| `deployed-dead-runtime-worker.json`, `deployed-dead-runtime-do.json` | dead-runtime study: 76 sequential probes over 318 s (1/10/30 s gaps) on a poisoned Worker isolate, `/reinit`, recovery by `/suicide`; DO `ctx.abort()` (does not recover) and the in-DO `/suicide` (recovers). The Worker file's `do_part` is superseded (it reported the Worker's isolate id) | `SPIKE_WORKER=cfnet-s8-v node scripts/dead-runtime.mjs [--only do]` (build with `--max 64`) |
| `deployed-hard-limit-base-2.json`, `deployed-load-base-collect.json`, `deployed-load-rec-collect-2.json` | fix round: single-request 1102 bracket (200, 240, 300, 400, 500, 600 MiB); `GC.Collect()`-after-step runs, default and `1m` | `scripts/hard-limit.mjs`, `scripts/deployed-load.mjs --collect-after` |
| `teardown-cfnet-s8-v-round2.log` | second teardown and verification after the fix-round deployments | `npx spike teardown`, `npx spike verify` |
| `deployed-do-base.json` | 12 DO instances (isolates, linear memory), idle eviction after 75 s, DO over the limit | `scripts/do-deployed.mjs` |
| `deployed-load-*.json` | recommended-defaults verification: workloads on a fresh isolate each (default GC, `nursery-size=1m`, `2m`, with explicit collect) | `scripts/deployed-load.mjs [--collect-after]` |
| `deployed-cpu-*.json` | platform `cpuTimeMs` of transient workloads per GC setting (**platform CPU varies about 2x between runs of identical code; compare only within one run**) | `scripts/cpu-compare.mjs` |
| `teardown-*.log` | teardown and by-name verification of `cfnet-s8` and `cfnet-s8-v` | `npx spike teardown`, `npx spike verify` |
