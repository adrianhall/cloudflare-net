# S8: heap and GC sizing under 128 MB

Result: `specs/spike-s8-result.md`. Evidence: `results/` (see its README).

- `dotnet/Stress.cs`: allocation scenarios (small objects, large arrays, touched arrays, 1 MiB step-like JSON, 100-row D1-like results), retained in named buckets or transient, plus `Stats` (GC counts, `GC.GetGCMemoryInfo`, `MONO_GC_PARAMS` readback).
- `worker/`: Worker and Durable Object over one .NET runtime per isolate. `?gc=<MONO_GC_PARAMS>` on the request that starts the runtime sets the GC parameters; `/stats`, `/alloc`, `/collect`, `/release`, `/hostlog`, `/suicide`, `/reinit`, `/do/<name>/<route>`.
- `scripts/build.mjs --variant <name> [--init MiB] [--max MiB] [--icu] [--gc ...] [--bootgc ...] [--stage-only [--from <variant>]] [--publish-only]`: publishes a link-flag variant to `dotnet/out/<name>` and stages it with S1's unchanged stager. `scripts/build-all.sh` publishes the whole matrix.
- Local drivers (one `cf dev` per scenario, ports 8820-8829): `gc-matrix`, `link-matrix`, `oom-matrix`, `live-curve`, `do-local`, `bad-params`. Deployed drivers: `limit`, `hard-limit`, `onekill`, `survive`, `do-deployed`, `deployed-load`, `cpu-compare` (all sequential requests; deploy with `SPIKE_WORKER=cfnet-s8[-v] npx spike deploy`).
