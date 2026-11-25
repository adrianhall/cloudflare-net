# Spike S1 result: Loader on workerd

Spec: `02-specification.md` §12.1. Code: `spikes/S1/` (kept, not throwaway) and `spikes/shared/`.

## 1. Summary / status

**Chunks A and B of 3 done.** Chunk B (interop, Node-compat matrix, Debug flavour, global-scope audit) is recorded in §4a–§4d.

**Chunk A:** A .NET 11 `browser-wasm` hello world runs in workerd through a hand-written host shim, locally under `cf dev` and deployed to the test account behind a Cloudflare Access application. `GET /` returns a string computed in C#.

- The stock `dotnet.js` loader could **not** be used unmodified, but a small publish-time patch set (7 stock patches (P1–P6, B1) plus diagnostics P7/P8 and audit-only P9, each asserting its match count) is enough. No relink with `-sDYNAMIC_EXECUTION=0` was needed.
- Deploy accepted: no codegen error, no 10021. Worker Startup Time 26 ms (first deploy), 16 ms (throwaway second deploy).
- Chunk C items (Webcil vs `.bin`, BCL breakdown, InvariantGlobalization size, 100 k leak test) are **pending** (see §4).
- `cfnet-s1` is deployed (Release, Lazy) for chunk C.

## 2. Environment

| Item | Version / value |
|---|---|
| .NET SDK / runtime pack | 11.0.100 / `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` 11.0.0, Emscripten 6.0.2 pack; workloads `wasm-tools`, `wasm-experimental` |
| `cf` | 1.0.0-rc.5 (project-local in `spikes/`, also the global one) |
| Wrangler | 4.168.0 (project-local; delegated builder) |
| workerd (local) | 1.20261123.1 (`workerd 2026-11-23`) |
| `@adrianhall/cloudflare-toolkit` | 2.8.0 (`cf-access-policy`) |
| Node | 26.13.1 |
| Host | macOS arm64 |
| Compat | date `2026-11-17`, flags `no_nodejs_compat`, `no_nodejs_compat_v2` |
| Hostname | `https://cfnet-s1.cfapps.uk` (custom domain), `workersDev: false` |

## 3. What was built

- `spikes/shared/`: `bin/spike.mjs` (`deploy`, `teardown`, `req`, `url`), `bin/cfw-scan.mjs`, `lib/{spike,cloudflare,service-token,access}.mjs`, `README.md`.
- `spikes/S1/dotnet/HelloWorker.csproj` + `Program.cs`: `Microsoft.NET.Sdk.WebAssembly`, `net11.0`, Mono, `WasmEnableThreads=false`, `BlazorWebAssemblyJiterpreter=false`, `InvariantGlobalization=true`, `PublishTrimmed` (full), `WasmEnableWebcil=false`, `WasmBundlerFriendlyBootConfig=true`, no fingerprinting. `[JSExport] Hello.Greet(string)` returns a string with `Environment.Version`, the RID and a computed sum.
- `spikes/S1/worker/host.mjs` (Lazy init, memoised promise) and `index.mjs` (`GET /`); `worker/dotnet/` is staged output (git-ignored).
- `spikes/S1/scripts/stage.mjs` (rename `.dll`→`managed/*.bin`, generate `boot.generated.mjs`, patch loader) and `scripts/build.mjs` (`dotnet publish -c Release` → stage → `cfw-scan`).
- `spikes/S1/cloudflare.config.ts`, `access.config.ts`, `spike.json`, `cfw-scan.allow.json`.
- Chunk B additions: `dotnet/Program.cs` interop (`Interop` class), `worker/{prelude,host,index}.mjs`, `scripts/{variants,probe}.mjs`, `scripts/build.mjs --variant <name>` (variants: `release`, `audit`, `nodecompat`, `nodecompat-patched`, `nodecompat-masked`, `debug`, `eager`, `partial`), `SPIKE_WORKER` support in the shared harness. Local probe: `node scripts/probe.mjs <variant> [--publish]` (writes `out/probe-<variant>.json`).
- Commands: `npm run build`, `cf dev`, `npm run deploy`, `npm run teardown`, `npm run req`, `npm run scan`, `npm run scan:bundle`.

### Loader patches (spec §6.1 rule 2), all in `scripts/stage.mjs`

| ID | File | Change | Why |
|---|---|---|---|
| P1 | `dotnet.js` | feature probe `new WebAssembly.Module(bytes)` → `WebAssembly.validate(bytes)` | compile from bytes is forbidden; `validate` is not |
| P2 | `dotnet.js` | the `compileStreaming` / `new WebAssembly.Module(buf)` / `WebAssembly.compile(buf)` branch → require the asset to already be a `WebAssembly.Module` | DEC-03; loader later calls `WebAssembly.instantiate(module, imports)` |
| P3 | `dotnet.runtime.js` | `new Function("proxy", …)` (debugger proxy) → throw | dead in Release |
| P4 | `dotnet.runtime.js` | 3× jiterpreter `new WebAssembly.Module(` → throw | dead with DEC-04 |
| P5 | `dotnet.js` | 4× literal `import("process"/"fs"/"url")` → throw | Wrangler's bundler resolves literal specifiers and fails; branches are Node-only |
| P6 | `dotnet.native.js` | `await import('node:module')` → throw | same; Node-only branch |
| P7 | `dotnet.js` | expose the loader's `ENVIRONMENT_IS_*` as `globalThis.__cfwEnv()` | diagnostic for the Node-compat matrix |
| P8 | `dotnet.native.js` | expose Emscripten's `ENVIRONMENT_IS_*` as `globalThis.__cfwEmEnv` | diagnostic |
| P9 | `dotnet.js`, `dotnet.runtime.js` | non-literal `import()` → `globalThis.__cfwImport` (only with `--audit`) | audit shim counts dynamic imports |
| B1 | boot config | `resolvedUrl: X` → `buffer: X, resolvedUrl: "bundle://X"` | assemblies supplied as ArrayBuffers (loader still wants a string `resolvedUrl`) |

Other facts about the loader (observed): the SDK's bundler-friendly `dotnet.js` imports `.wasm`/`.dll` and passes them as URLs (`fetch`), so it does not work in workerd as emitted; the publish-root `dotnet.js` (template) plus our own import list does. The runtime's own `instantiateWasm` hook instantiates the precompiled module, so we did **not** need to supply our own `instantiateWasm`; the spec's sketch (user `instantiateWasm` + `new WebAssembly.Instance`) was not used. `.withExitOnUnhandledError` does not exist in this loader's builder API.

## 4. Results per S1 exit criterion

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 1 | `GET /` returns a string computed in C# | **Done** | local and deployed, below |
| 2 | `cfw-scan` finds no forbidden constructs (or patch removes them) | **Done (with reviewed residue)** | unpatched output of the 4 JS files has 20 findings (after removing comment/false-positive matches); after patches P1–P6: 0 unreviewed, 9 reviewed-and-accepted sites (not reachable, reasons in `cfw-scan.allow.json`). Same result on the Wrangler bundle (`cf build` output). |
| 3 | Deploy accepted, no codegen error, no 10021 | **Done** | `cf deploy` OK, `Worker Startup Time: 26 ms` |
| 4 | JSExport async, JSImport round trips | **Done** (local, and deployed on `cfnet-s1` and `cfnet-s1-debug`); needs a request-context linger, see §4a | §4a |
| 5 | Node compat off works (flags) or masking works, loader on shell path | **Done**: flags put the loader on the shell path; masking also works; Node compat left on takes the Node path and still initialises | §4b |
| 6 | Global-scope audit; Lazy proven to deploy | **Done**: Lazy deploys and serves; audit table written; Eager does not work, partial-eager is possible only as a no-benefit stub | §4c |
| 7 | Sizes per component; Webcil vs `.bin` | **Sizes per file recorded** (below); BCL breakdown and Webcil comparison pending (chunk C) | |
| 8 | Handle-release leak test | pending (chunk C) | |

### cfw-scan on real Release output

Command: `npm run build` (ends with `cfw-scan worker --allow-file cfw-scan.allow.json`) →
`cfw-scan: 6 file(s) scanned, 0 finding(s), 9 accepted (reviewed)`; `npm run scan:bundle` → `1 file(s) scanned, 0 finding(s), 9 accepted (reviewed)`.

Un-patched findings in the real files (the answer to "what does the stock output contain"):

- `dotnet.js` (loader): the probe `new WebAssembly.Module` (P1), `compileStreaming`, `new WebAssembly.Module(buf)`, `WebAssembly.compile` (P2), Node-only `import("process"/"fs"/"url")` (P5), non-literal `import()` of asset modules when `moduleExports` is not an object (accepted).
- `dotnet.runtime.js`: `new Function("proxy", …)` in the debugger proxy (P3), 3× jiterpreter `new WebAssembly.Module` (P4), `import(url)` for `JSHost.ImportAsync` (accepted), `WebAssembly.instantiate(module, imports)` (accepted: Module argument).
- `dotnet.native.js` (Emscripten glue): **no `eval`/`new Function`** in this Release build (DEC-50: confirmed for the hello world). Residual: `instantiateArrayBuffer` and `instantiateStreaming` fallbacks (unreached: runtime installs `instantiateWasm`; streaming guarded by `!ENVIRONMENT_IS_SHELL`), and `convertJsFunctionToWasm` `new WebAssembly.Module(bytes)` (Emscripten `addFunction` fallback; **unreached by S1 but must be re-checked whenever `addFunction` can be hit**).

The scanner is text-based; the allow file records why each remaining site is not reachable, so a new site fails the build.

### Local run (`cf dev`)

```
$ curl -si localhost:8787/
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8

Hello, workerd, from .NET 11.0.0 (browser-wasm); sum of squares 1..1000 = 333833500
```

`GET /?name=Adrian` → `Hello, Adrian, from .NET 11.0.0 …`; `GET /x` → 404. First request (runtime start, Lazy) 78 ms, warm 1–2 ms (wrangler log, local).

### Deployed (`cfnet-s1`, behind Access)

```
$ npx spike req --noauth      → HTTP 302 -> https://cf-adrian-hall-internal-demo.cloudflareaccess.com/cdn-cgi/access/login/cfnet-s1.cfapps.uk   (our Access app; not error 1050)
$ npx spike req               → HTTP 200   Hello, workerd, from .NET 11.0.0 (browser-wasm); sum of squares 1..1000 = 333833500
$ npx spike req --path /nope  → HTTP 404   Not found
```

Five sequential warm requests with the service token from this laptop: 84–126 ms total each (includes DNS-pinned TLS, Access, edge). A true cold-start measurement is S2's job.

## 4a. Interop round trips (exit criterion 4)

Routes (`spikes/S1/worker/index.mjs`, C# in `dotnet/Program.cs`, host functions in `worker/host.mjs` via `setModuleImports("cfw", ...)`):

| Route | Exercises |
|---|---|
| `/interop/async-export?name=&ms=` | JS awaits a `[JSExport] Task<string>`; C# awaits `Task.Delay` (.NET timer) and a JS promise |
| `/interop/sync-import?text=` | `[JSExport]` calls a sync `[JSImport] string HostUpper(string)` |
| `/interop/async-import?ms=` | `[JSExport] Task<string>` awaits an async `[JSImport] Task<string>` (JS `setTimeout` promise) |
| `/interop/fetch?url=` | C# awaits a host `fetch()` of a public URL (default `https://cloudflare.com/cdn-cgi/trace`) |
| `/interop/bytes?data=` | `byte[]` JS→C#→JS (`Uint8Array` in, `Uint8Array` out), C#→JS `byte[]` copy, and `ArraySegment<byte>` as `MemoryView` filled in place by JS |

Observed, local (`node scripts/probe.mjs release`, all HTTP 200) and deployed on `cfnet-s1` with the service token (all HTTP 200):

```
/interop/async-export?name=A&ms=20 -> async hello A after 20 ms (managed thread 1)
/interop/sync-import?text=hi       -> C# got 'HI' from JS
/interop/async-import?ms=20        -> C# awaited JS promise (20 ms) -> payload-from-js
/interop/fetch                     -> C# received 196 chars; first line: fl=774f3      (deployed; local 205 chars)
/interop/bytes                     -> input   11 bytes: [104,101,108,108,111,32,98,121,116,101,115]
                                      xor 0x2a (C# byte[] out): [66,79,70,70,69,10,72,83,94,79,89] type=Uint8Array
                                      xor again == input: true
                                      js checksum of 11 bytes = 1115; segment filled by JS = [0,0,64,65,66,67,0,0]
```

The same routes gave the same outputs on the Debug build, locally (all six probe requests) and deployed (`cfnet-s1-debug`, since torn down: `/`, async-import ×2, async-export, fetch, bytes).

**Finding: async interop hangs on the second request unless the request context is kept alive after the handler.** First version of the Worker: the first async interop request succeeded, every later request that needed a .NET continuation failed with "The Workers runtime canceled this request because it detected that your Worker's code had hung" (local, reproducible in any order: async-import then async-export, or two async-imports). `sync-import` and `bytes` were unaffected. Audit trace (`setTimeout` recorded with delay, caller and whether its callback fired): the runtime schedules zero-delay timeouts through `safeSetTimeout` (called from wasm, `xc`); the last one scheduled at the end of request 1 never fired because workerd cancels timers still pending when a request ends; request 2's JS promise resolved but no further `setTimeout(0)` was ever scheduled (the managed side believes a pump is already pending). Fix observed to work: after the handler, `ctx.waitUntil(new Promise(r => setTimeout(r, 0)))` in a `finally` block (a 15 ms linger also works; a `waitUntil` started *before* the handler does not, because it can expire before the runtime's own timer is scheduled). With that, 9 mixed async requests in a row pass locally, and the deployed runs above passed. A runtime patch to the `Sa||(Sa=...)` guard was tried and was **not** needed (removed).

## 4b. Node-compat matrix (exit criterion 5, DEC-46)

Compat date 2026-11-17 in all rows. (a) flags `no_nodejs_compat`+`no_nodejs_compat_v2`; (b) flags dropped, loader's Node-only `import()`s left intact; (c) = (b) plus the host masking `process` (`prelude.mjs` sets `globalThis.process = undefined` before the loader modules evaluate and restores it after init). A fourth row, (b′), is (b) with the stage patches P5/P6 applied (Node imports replaced by a throw). Environment detection read from the loader (`P7`) and the Emscripten glue (`P8`) diagnostic patches. Local = `cf dev` (workerd 2026-11-23); deployed = `cfnet-s1` / `cfnet-s1-var`.

| Variant | `process` visible | Loader (`dotnet.js`) env | Emscripten glue env | Init | Upload (raw / gzip) | Startup Time (deploy) |
|---|---|---|---|---|---|---|
| (a) `release` | `undefined` | shell | worker (`WorkerGlobalScope` exists), not shell, not node | OK local + deployed | 3163.05 / 1134.59 KiB | 14, 15 ms |
| (b) `nodecompat` | object, `versions.node` = `22.23.4` (local and deployed) | **node** | worker + **node** | **OK** local + deployed (Node path taken, no failure observed) | 3162.79 / 1134.47 KiB | 24 ms |
| (b′) `nodecompat-patched` | object | node | n/a | **fails** locally: `The Node.js process.exit(1) API was called. Canceling the request.` | 3162.93 / 1134.57 KiB | not deployed |
| (c) `nodecompat-masked` | hidden during init, restored after | shell | worker, not node | OK local + deployed | 3162.80 / 1134.47 KiB | 27 ms |

Findings:
- Node compat on does not add polyfill bytes at this compat date (size delta ≈ 0; workerd provides the Node APIs natively).
- The loader does take the Node branches when `process.versions.node` exists, but with `buffer` assets hello still initialises; the Node-only path is therefore not an outright failure for hello, but it is the unsupported/untested path, and it must not be combined with the P5/P6 patches (b′ fails). Wrangler's bundler needs P5/P6 only when Node compat is off (it cannot resolve the literal `import("process")`).
- Startup Time single samples: (a) 14–26 ms across deploys, (b)/(c) 24–27 ms: within the (a) spread, so no conclusion.
- Emscripten sees `ENVIRONMENT_IS_WORKER` = true in workerd (it tests `globalThis.WorkerGlobalScope`) while the .NET loader sees shell; both work.

## 4c. Global-scope audit (exit criterion 6, DEC-15)

Shim: `worker/prelude.mjs` (variant `audit`): wraps `crypto.getRandomValues`, `crypto.randomUUID`, `setTimeout`/`setInterval`/`clearTimeout`/`clearInterval`/`queueMicrotask`, `fetch`, `Date.now`, `new Date()`/`Date()`, `performance.now`, and (via stage patch P9) the loader's non-literal `import()`. Each call is tagged with the phase: `module` (synchronous module evaluation), `idle` (after module evaluation, no request), `init` (inside the first request while the runtime starts), `request`. Probe: `node scripts/probe.mjs audit` → `GET /audit`.

**Clock at module scope: 0.** `Date.now()` = 0 and `performance.now()` = 0 at module scope, locally and deployed (`moduleScope` field of `/audit`, `/_early`). Inside requests, deployed `performance.now()` reads only advance with I/O: `initMs` and `handlerMs` measured inside the Worker were `0` on the deployed Worker (locally init measured 48–56 ms). In-Worker timing is therefore useless for startup; use external wall time (first request after deploy, via the service token, through Access: 215–316 ms, warm repeat 112–132 ms, noisy, not S2-grade) or Workers Logs.

Call table for the **Lazy** audit variant (identical locally and for the deployed `nodecompat` run, apart from `queueMicrotask` ×2 on the Node path):

| Order | Call | Phase | Count | Note |
|---|---|---|---|---|
| 1 | `new Date()` | module | 1 | no args; clock = 0 |
| 2 | `performance.now` | init | 1 | start of init |
| 3 | `setTimeout(…, 0)` | init | 1 | loader kick-off (`dotnet.js` `create()`); **disallowed in global scope**, see Eager |
| 4 | `Date.now` | init | 37 | then 4 more after 6 `performance.now` calls |
| 5 | `performance.now` | init | 8 total | |
| – | `setTimeout` | request | 2–3 | the interop/handler timers |
| – | `crypto.getRandomValues` | request | 1 | seen once during an async interop call (`/interop/async-import`), not during init |
| – | **not called** | – | 0 | `crypto.getRandomValues`/`randomUUID` during init, `setInterval`, `fetch` during init, `queueMicrotask` (except Node path), dynamic `import()`, `clearTimeout` |

So runtime init needs a timer (`setTimeout(0)`), the clock (`Date.now`, `performance.now`), and no randomness, no network.

**Eager** (variant `eager`: `ensureRuntime("module")` at module scope):
- Local, `cf dev`: `Error in mono_download_assets: Error: Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope.` The first request then hangs ("Worker's code had hung"): the failed init leaves the loader singleton unusable even though `ensureRuntime` clears its memo and retries.
- Deployed (`cfnet-s1-var`): **deploy accepted** (no validation error, no 10021), Startup Time 47 ms (first), 20 ms (second deploy). Module-scope error recorded by the shim: the same "Disallowed operation called within global scope…" thrown by `globalThis.setTimeout` from `create()`. Requests then fail with HTTP 500 `Error: This promise was created by a request that has since ended, so it can never settle. With the handle_cross_request_promise_resolution compatibility flag, a promise can only settle in the request that created it…`. Eager is therefore **not possible** with the stock loader: the init needs `setTimeout`, and the memoised promise cannot be shared across requests either.

**Partial-eager** (variant `partial`): at module scope `new WebAssembly.Instance(dotnet.native.wasm Module, stub imports)` (57 function imports stubbed from `WebAssembly.Module.imports`):
- Local and deployed: **allowed** (193 exports, no error); deploy accepted, Startup Time 24 ms (Lazy: 14–26 ms, so no measurable cost either way; the clock is frozen, so the instance cost itself reads 0).
- **Not adoptable**: the instance needs the real imports, which the Emscripten glue builds only inside `create()`, which needs `setTimeout`. No further synchronous step exists in the stock loader, so the "furthest synchronous step" is the stub instance. Without a loader patch that moves the timer out of the module-scope path, partial-eager gives no benefit.

Recommendation (DEC-15): **keep Lazy as the default; reject Eager; do not pursue partial-eager** unless S2 shows `WebAssembly.instantiate(module, imports)` dominating first-request cost (it would then need a loader patch to drive `create()` synchronously up to the point where it needs a timer).

## 4d. Debug flavour (shows 4, DEC-50)

Variant `debug`: `dotnet publish -c Debug`, runtime JS left unpatched (P3/P4 skipped) to see what the scan reports; P1/P2/P5/P6 still applied.
- Files: `dotnet.runtime.js` is **byte-identical** to the Release one (cmp); `dotnet.native.js` and `dotnet.native.wasm` differ slightly (wasm 1,545,641 vs 1,565,473 bytes); Debug also ships `Microsoft.DotNet.HotReload.WebAssembly.Browser` (5 assemblies). There is no `cspPolicy` string anywhere in the runtime or loader JS, so there is nothing to set.
- `cfw-scan` on the Debug stage (no allow file): 16 findings = the 9 reviewed Release sites + `new Function("proxy", …)` (debugger proxy, 2 hits: `new-Function` and `Function-call`) + 3 jiterpreter `new WebAssembly.Module` + the 2 audit-only `import()` lines in `prelude.mjs`. No `invoke-cs`/`invoke-js` `new Function` exists in this runtime pack (grep for `Function` in `dotnet.runtime.js`: only the debugger proxy), so the premise of DEC-50 about Debug-gated interop `new Function` does **not** hold for the 11.0.0 pack.
- Local workerd: accepts it; hello and all eight interop checks pass (200). Deployed as `cfnet-s1-debug` behind its own Access app/policies: accepted (Startup Time 15 ms, upload 3319.79 / 1196.06 KiB = +157 / +62 KiB vs Release), unauthenticated 302 to Access, service token 200, hello and interop 200. Torn down by name afterwards: Worker, custom domain, Access app, both policies verified gone.
- Conclusion: Debug works on workerd unpatched for the paths exercised because the debugger-proxy `new Function` is never called; that dead code would still fail `cfw-scan`, so deploys should keep using Release (+P3/P4).

## 5. Measurements

Deploy output: `Total Upload: 3119.96 KiB / gzip: 1116.34 KiB`; `Worker Startup Time: 26 ms` (cfnet-s1), `16 ms` (throwaway second deploy). `cf workers check` (local profile, not predictive): startup profile window 19.2 ms, active 12.7 ms. `cf build` bundle: 3,194,841 bytes raw, 1,142,926 gzip.

Per file in `worker/dotnet/` (gzip -9, brotli default):

| File | Raw | gzip | brotli |
|---|---:|---:|---:|
| `dotnet.native.wasm` (relinked, see §6) | 1,565,473 | 584,522 | 467,595 |
| `managed/System.Private.CoreLib.bin` | 1,087,488 | 416,274 | 346,764 |
| `dotnet.runtime.js` (patched) | 197,616 | 56,828 | 47,565 |
| `dotnet.native.js` | 187,573 | 46,661 | 39,107 |
| `dotnet.js` (loader, patched) | 36,273 | 11,416 | 10,263 |
| `managed/System.Runtime.InteropServices.JavaScript.bin` | 34,304 | 15,751 | 13,808 |
| `managed/System.Console.bin` | 14,336 | 6,778 | 5,995 |
| `managed/HelloWorker.bin` | 6,656 | 3,104 | 2,703 |

Only four assemblies ship (trimming removed the facades). Webcil is off.

## 6. Deviations from the spec and why

- **Paths/names (user overrides):** `spikes/S1/`, kept; results in this file.
- **`InvariantGlobalization=true` forces a native relink** (`WasmApp.Common.targets`: "WasmBuildNative is required because InvariantGlobalization=true"); `WasmBuildNative=false` errors. So `dotnet.native.wasm` is linked locally (wasm-tools, ~24 s), not the prebuilt runtime-pack binary. The link line still includes the ICU static libs; the resulting wasm is 1.57 MB. Consequence for DEC-48/US-SDK: the "prebuilt runtime, no wasm-tools" assumption does not hold when invariant globalization is on; whether to drop `InvariantGlobalization` (and ship ICU data) is to be decided with S2's size and startup data. **Open.**
- **User `instantiateWasm` not needed** (see §3): the loader's own instantiate path accepts a precompiled Module once P2 is applied.
- **Boot config from the SDK's generated `dotnet.js`** is reused by the stager (text extraction between `/*json-start*/` and `/*json-end*/`), instead of an SDK-emitted asset table; the later packaging task should emit this natively.
- **Hostname:** custom domain, not workers.dev (README explains).
- **Service token via OAuth login:** see Open issues.
- `cf dev` / `cf deploy` work with Wrangler as the delegated builder, with no `wrangler.jsonc` and no module rules: Wrangler's default rules (`.bin` → Data, `.wasm` → CompiledWasm) applied unchanged in the cf-generated config. (That is S5's question; here it simply worked for this layout.)
- `cf-access-policy` needs `domain` ∈ `destinations`; destinations use the bare hostname.

## 7. Decisions affected

| ID | Status |
|---|---|
| DEC-03 | **Confirmed with a caveat:** native wasm is imported as `WebAssembly.Module` and never compiled from bytes, but the stock loader needs patch P2 (and P1) to allow it; own `instantiateWasm` unnecessary. |
| DEC-04 | **Confirmed:** with the jiterpreter disabled (`runtimeOptions` carry the three `--no-jiterpreter-*` flags) nothing compiles at runtime; its `new WebAssembly.Module` sites are patched to throw (P4). |
| DEC-15 | **Recommendation: keep Lazy as the default, Eager rejected, partial-eager not pursued** (evidence §4c). Init needs `setTimeout` (disallowed in global scope) and a memoised promise cannot cross requests; the deploy itself is accepted, the Worker then 500s. The Eager opt-in described in DEC-15 cannot be offered with the stock loader. Clock is 0 at module scope; in-Worker timers read 0 when deployed, so DEC-37/`startup_time_ms` must be measured externally. |
| DEC-17 | pending (chunk C) |
| DEC-29 | **Confirmed for `.bin` Data and `.wasm` CompiledWasm** under Wrangler defaults via `cf` (module rules not exposed by `cf` were not needed); S5 still owns the general case. |
| DEC-46 | **Flags confirmed:** hello runs with `no_nodejs_compat` + `no_nodejs_compat_v2`, compat date 2026-11-17. **Masking fallback confirmed** (variant (c)); Node compat left on also initialises (loader takes the Node path) but is the untested path, and combining it with the P5/P6 patches fails (§4b). **Recommendation: keep the flags as the primary mechanism; keep masking as the documented fallback; `CFW2010` should still warn.** Note: Wrangler's bundler needs P5/P6 even with Node compat off, because it resolves literal `import("process")`. |
| DEC-50 | **Confirmed for hello world, premise corrected:** Release `dotnet.native.js` has no `eval`/`new Function`; the only `new Function` is the runtime's debugger proxy (P3). The 11.0.0 runtime JS has **no** Debug-gated `invoke-cs`/`invoke-js` `new Function` and no `cspPolicy`, and Debug and Release `dotnet.runtime.js` are identical, so the `cspPolicy` fallback is moot for this pack. Debug builds run and deploy (§4d) but fail an unpatched `cfw-scan`; **recommendation: deploys stay on Release (+P3/P4).** No relink for `DYNAMIC_EXECUTION` needed. |

Proposed new decision (for a later phase to act on): **the generated host must call `ctx.waitUntil(setTimeout-0 promise)` after every handler** (§4a); without it every async .NET continuation after the first request hangs. The InvariantGlobalization relink note above still affects DEC-48.

## 8. Open issues

0. **`spikes/.npmrc` (`install-strategy=linked`) is committed by the user** (`fa56b7a`), not by the agent, because CC Safety Net blocks agents from staging `.npmrc` files (rule `secret.basename.npmrc`). Without the linked strategy npm hoists Wrangler to `spikes/node_modules` and `cf` reports it as not installed; fallback if the file is ever absent: `npm install --install-strategy=linked` in `spikes/`.

1. **`.env` API token cannot manage service tokens** (create returns 403 / code 1010; list returns an empty list). Missing permission: "Access: Service Tokens Write" (and read). The harness uses the developer's `cf auth login` OAuth profile for the token only. For CI the `.env` token needs that permission added; `.env.example` lists "Access: Edit" only.
2. **A brand-new custom hostname is negatively cached by the local resolver and by 1.1.1.1 for minutes** (curl exit 6 / HTTP 0 in the deploy smoke test although the Worker is live). The smoke test waits up to ~2 minutes per check, so `deploy` can take several minutes before it reports. Pinning to any other Cloudflare IP does not work (error 1034).
3. Invariant globalization forces a relink (see §6).
4. `convertJsFunctionToWasm` residue in the Emscripten glue (see §4).
5. Teardown was proven on a throwaway deploy (`cfnet-s1tmp`: Worker, custom domain, Access app, both policies verified gone by name; the shared token `cfnet-spikes` kept). `cfnet-s1` has **not** been torn down.
6. Deployed resources now: Worker `cfnet-s1`, custom domain `cfnet-s1.cfapps.uk`, Access app `cfnet-s1`, policies `cfnet-s1-service` and `cfnet-s1-admin`, service token `cfnet-spikes` (one token; a duplicate created during harness debugging was deleted by id).
7. (chunk B) **Request linger is a hard requirement** for async interop (§4a); its minimal safe value was only tested at 0 ms and 15 ms, locally and deployed at 0 ms. Whether it holds under concurrent requests on one isolate is untested (S9/S2).
8. (chunk B) The deployed `performance.now()`/`Date.now()` do not advance during CPU work, so in-Worker startup timing is unavailable; the cold numbers above are external wall times through Access, from one laptop, one sample each.
9. (chunk B) Extra Workers created and removed: `cfnet-s1-var` (nodecompat, nodecompat-masked, partial, eager versions) and `cfnet-s1-debug`; both torn down and verified gone by name. `cfnet-s1` was re-deployed from a clean Release build (Startup Time 15 ms, upload 3163.29 / 1134.63 KiB) and serves 200 through the service token.
