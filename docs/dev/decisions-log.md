# Implementation decisions log

Decisions taken where the spec ([specs/02-specification.md](../../specs/02-specification.md) v0.11) left room, and deviations written as
**planned → actual, reason**. IDs are `IMP-n`; spec decisions are `DEC-n`.

## P1 walking skeleton

| ID | Decision |
| --- | --- |
| IMP-1 | **Library `[JSExport]` works (DEC-71 proven).** `Cloudflare.Workers.Internal.Entry` in `Cloudflare.Workers.dll` survives `TrimMode=full`, is reachable through `getAssemblyExports("Cloudflare.Workers")`, `runMain()` returns after `Main`, and the generated `[ModuleInitializer]` in the user assembly runs before it (hello served under `cf dev`, 2026-11-26). The SDK-shipped source shim fallback was **not** needed and is not built. |
| IMP-2 | **Routing before the lock (orchestrator decision).** Sync JSExport `int Entry.Route(string method, string path)` returns `(index << 1) \| asyncBit`, or `-404`/`-405`. The host then calls sync `HandleFetch(route, envH, ctxH, frame) → byte[]` with no lock (also for 404/405), or under the lock `HandleFetchAsync(route, …) → Task<int>` and `TakeResult(id)`. The manifest `http` entries carry `"async"`. |
| IMP-3 | **Version pin.** One version (`0.1.0-dev.1`) in `Directory.Build.props`; `global.json` `msbuild-sdks` must carry the same value (checked by `eng/pack.mjs`). Edits to the SDK are picked up because `nuget.config` sets a repo-local `globalPackagesFolder` (`artifacts/nuget-cache`) and `eng/pack.mjs` purges only `cloudflare.workers*` from it. |
| IMP-4 | **Spikes are shielded** from the repo build settings by empty `spikes/Directory.Build.props` and `spikes/Directory.Packages.props` (central package management would break their `PackageReference Version`). Spike code itself is untouched. |
| IMP-5 | **Generator delivery (DEC-26 refinement).** The generator DLL is embedded as an analyzer asset in the `Cloudflare.Workers` package (no second package dependency, which would load it twice); `Cloudflare.Workers.Generators` is also packed on its own. |
| IMP-6 | **Host build sets `UseMonoRuntime=false`** (the WebAssembly SDK defaults it to true, which asks a host-RID build for a Mono runtime pack). Size-first defaults apply only to publish (`CloudflarePublish=true`) so host tests keep the normal runtime config. Properties that depend on user-set `Cloudflare*` values (`RunAOTCompilation`, `WasmBuildNative`) are computed in `Sdk.targets`, after the project body. |
| IMP-7 | **Manifest file** is `CloudflareManifest.g.cs` with the JSON inside an `#if false` block between the markers (so it is never compiled and costs no assembly bytes); `*/` inside the JSON is escaped. |
| IMP-8 | **Generator-internal diagnostic `CFW0090`** ("handler cannot be bound": bad route template, parameter without a route value, type mismatch, bad return type, no usable constructor, non-HTTP trigger). The spec's table has no ID for these yet. `CFW0001` and `CFW0012` are as specified; `CFW0012` fires on equal precedence signature (same method, same literal/constraint shape), not on literal-versus-parameter overlap, which resolves by specificity (literal, constrained, plain, optional, catch-all). |
| IMP-9 | **Handler construction** in P1: parameterless constructor or one taking `WorkerContext`; static methods need none. DI is P2. |
| IMP-10 | **Scheduler hook timing.** `host.mjs` installs it right after `create()` and before `runMain()` (the `Module` object only exists after `create()`); no managed code runs before it. |
