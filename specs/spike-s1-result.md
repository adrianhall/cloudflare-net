# Spike S1 result: Loader on workerd

Spec: `02-specification.md` §12.1. Code: `spikes/S1/` (kept, not throwaway) and `spikes/shared/`.

## 1. Summary / status

**S1 complete (chunks A, B and C done).** A .NET 11 `browser-wasm` hello world runs in workerd through a hand-written host shim, locally under `cf dev` and deployed behind a Cloudflare Access application; interop, Node-compat, Debug flavour, global-scope audit, Webcil vs `.bin`, size closure, globalization and the 100 k handle-release test were all run and are recorded below. All `cfnet-s1*` resources were torn down at the end (§12); only the shared service token `cfnet-spikes` remains.

Headline results:
- **The stock loader cannot be driven unmodified, but a small, assertion-guarded publish-time patch set is enough** (P1–P6, B1; no relink for `DYNAMIC_EXECUTION`, no user `instantiateWasm`). Deploy accepted, no codegen error, no 10021, Worker Startup Time 14–41 ms across the 23 deploys of variants that serve (single samples; the non-serving Eager variant reported 47 and 20 ms; see §4e/§4g for the spread).
- **Host requirement discovered in chunk B: the host must keep the request context alive after the handler (`ctx.waitUntil(new Promise(r => setTimeout(r, 0)))` in a `finally`).** Mono schedules zero-delay timeouts that workerd cancels when the request ends; without the linger every async .NET continuation after the first request hangs ("Worker's code had hung"). Details §4a.
- **Lazy stays the default; Eager is impossible with the stock loader** (init needs `setTimeout`, disallowed in global scope; the memoised promise also cannot cross requests). §4c.
- **Deployed `performance.now()`/`Date.now()` do not advance during CPU work** (module scope reads 0): in-Worker timing is useless; S2/S8 must use Workers Logs / Observability CPU and wall time. §4c.
- **Webcil gives no measurable startup gain over `.bin`** (DEC-17: keep `.bin`). §4e.
- **Hello costs 3.17 MB raw / 1.14 MB gzip; `InvariantGlobalization=true` forces a native relink (wasm-tools) but saves 2.3 MB raw / 0.88 MB gzip against the prebuilt-ICU path.** §4f, §4g.
- **Handle release works:** 100 000 requests (5 M JS proxies + 5 M managed callbacks) under workerd: memory plateaus, `FinalizationRegistry` callbacks fire (99.3–99.6 % of dropped objects finalised); the explicit-`Dispose` run plateaued one growth step lower (79.8 vs 95.8 MB; one run per arm, an observation only). 5 000 deployed requests: no failures, 5 isolates observed at sample points. §4h.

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

- `spikes/shared/`: `cli/spike.mjs` (`deploy`, `teardown`, `req`, `url`), `cli/cfw-scan.mjs`, `lib/{spike,cloudflare,service-token,access}.mjs`, `README.md`.
- `spikes/S1/dotnet/HelloWorker.csproj` + `Program.cs`: `Microsoft.NET.Sdk.WebAssembly`, `net11.0`, Mono, `WasmEnableThreads=false`, `BlazorWebAssemblyJiterpreter=false`, `InvariantGlobalization=true`, `PublishTrimmed` (full), `WasmEnableWebcil=false`, `WasmBundlerFriendlyBootConfig=true`, no fingerprinting. `[JSExport] Hello.Greet(string)` returns a string with `Environment.Version`, the RID and a computed sum.
- `spikes/S1/worker/host.mjs` (Lazy init, memoised promise) and `index.mjs` (`GET /`); `worker/dotnet/` is staged output (git-ignored).
- `spikes/S1/scripts/stage.mjs` (rename `.dll`→`managed/*.bin`, generate `boot.generated.mjs`, patch loader) and `scripts/build.mjs` (`dotnet publish -c Release` → stage → `cfw-scan`).
- `spikes/S1/cloudflare.config.ts`, `access.config.ts`, `spike.json`, `cfw-scan.allow.json`.
- `spikes/S1/results/`: tracked measurement files (`probe-*`, `size-*`, `leak-*`, `bench-*`; `results/README.md` lists the commands that regenerate them). Build output stays in the ignored `out/`, `dotnet/out/`, `worker/dotnet/`.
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
| 2 | `cfw-scan` finds no forbidden constructs (or patch removes them) | **Done (with reviewed residue)** | unpatched output of the 4 JS files has 20 findings (after removing comment/false-positive matches); after patches P1–P6: 0 unreviewed findings, 11 reviewed-and-accepted sites (9 loader/runtime/glue sites plus the 2 audit-only `import()` lines in `prelude.mjs`; unreachable; reasons and pinned counts in `cfw-scan.allow.json`). Same count on the Wrangler bundle (`cf build` output). |
| 3 | Deploy accepted, no codegen error, no 10021 | **Done** | `cf deploy` OK, `Worker Startup Time: 26 ms` |
| 4 | JSExport async, JSImport round trips | **Done** (local, and deployed on `cfnet-s1` and `cfnet-s1-debug`); needs a request-context linger, see §4a | §4a |
| 5 | Node compat off works (flags) or masking works, loader on shell path | **Done**: flags put the loader on the shell path; masking also works; Node compat left on takes the Node path and still initialises | §4b |
| 6 | Global-scope audit; Lazy proven to deploy | **Done**: Lazy deploys and serves; audit table written; Eager does not work, partial-eager is possible only as a no-benefit stub | §4c |
| 7 | Sizes per component; Webcil vs `.bin` decision applied | **Done**: per-component and per-BCL-addition sizes (§4f); Webcil vs `.bin` compared on size, deploy time, Startup Time, local init (§4e): **keep `.bin`** | §4e, §4f, §4g |
| 8 | Handle-release leak test passes (100 k requests) | **Done**: memory plateaus, finalizers fire, explicit Dispose comparison, 5 k deployed run | §4h |

### cfw-scan on real Release output

Final tree, observed 2026-11-25. `npm run build` (clean publish, stage, strict scan; exit 0), last lines:

```
$ node ../shared/cli/cfw-scan.mjs worker --allow-file cfw-scan.allow.json
ACCEPTED worker/dotnet/dotnet.js:5:16874  [dynamic-import-nonliteral]  Only reached when an asset's moduleExports is not an object or a library initializer is configured; boot.generated.mjs supplies namespace objects and no initializers.
ACCEPTED worker/dotnet/dotnet.js:5:29619  [dynamic-import-nonliteral]  Only reached when an asset's moduleExports is not an object or a library initializer is configured; boot.generated.mjs supplies namespace objects and no initializers.
ACCEPTED worker/dotnet/dotnet.js:5:29805  [dynamic-import-nonliteral]  Only reached when an asset's moduleExports is not an object or a library initializer is configured; boot.generated.mjs supplies namespace objects and no initializers.
ACCEPTED worker/dotnet/dotnet.js:5:30037  [dynamic-import-nonliteral]  Only reached when an asset's moduleExports is not an object or a library initializer is configured; boot.generated.mjs supplies namespace objects and no initializers.
ACCEPTED worker/dotnet/dotnet.native.js:459:26  [WebAssembly.instantiate]  Emscripten fallback (instantiateArrayBuffer); not reached because the runtime installs Module.instantiateWasm, which instantiates the precompiled Module.
ACCEPTED worker/dotnet/dotnet.native.js:484:51  [instantiateStreaming]  Guarded by !ENVIRONMENT_IS_SHELL; workerd without Node compat is a shell.
ACCEPTED worker/dotnet/dotnet.native.js:4599:20  [new-WebAssembly.Module]  convertJsFunctionToWasm (Emscripten addFunction fallback). Not reached by the S1 hello world; REVIEW in later spikes if addFunction is used.
ACCEPTED worker/dotnet/dotnet.runtime.js:4:64299  [dynamic-import-nonliteral]  JSHost.ImportAsync (JS module import by URL); not used by S1; requires a URL anyway (spec 6.1).
ACCEPTED worker/dotnet/dotnet.runtime.js:4:182674  [WebAssembly.instantiate]  Called with the precompiled WebAssembly.Module from wasmCompilePromise, not bytes.
ACCEPTED worker/prelude.mjs:101:27  [dynamic-import-nonliteral]  __cfwImport, installed only when variant.audit is on (audit-only counter that forwards the loader/runtime non-literal import() calls); never installed in the release variant.
ACCEPTED worker/prelude.mjs:103:12  [dynamic-import-nonliteral]  __cfwImport, installed only when variant.audit is on (audit-only counter that forwards the loader/runtime non-literal import() calls); never installed in the release variant.
cfw-scan: 9 file(s) scanned, 0 finding(s), 11 accepted (reviewed)

build OK (variant release)
```

`npm run scan:bundle` (`cf build` then `cfw-scan` on the Wrangler bundle; exit 0), last lines:

```
> scan:bundle
> cf build && cfw-scan .cloudflare/output/v1 --allow-file cfw-scan.allow.json

├  Build
│  Delegating to Wrangler
◆  Build complete
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:98:27  [dynamic-import-nonliteral]  Same sites as dotnet.js/dotnet.runtime.js, now inlined in the Wrangler bundle (see above).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:100:12  [dynamic-import-nonliteral]  Same sites as dotnet.js/dotnet.runtime.js, now inlined in the Wrangler bundle (see above).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:641:103  [dynamic-import-nonliteral]  Same sites as dotnet.js/dotnet.runtime.js, now inlined in the Wrangler bundle (see above).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:970:157  [dynamic-import-nonliteral]  Same sites as dotnet.js/dotnet.runtime.js, now inlined in the Wrangler bundle (see above).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:973:161  [dynamic-import-nonliteral]  Same sites as dotnet.js/dotnet.runtime.js, now inlined in the Wrangler bundle (see above).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:978:171  [dynamic-import-nonliteral]  Same sites as dotnet.js/dotnet.runtime.js, now inlined in the Wrangler bundle (see above).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:3299:96  [dynamic-import-nonliteral]  Same sites as dotnet.js/dotnet.runtime.js, now inlined in the Wrangler bundle (see above).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:6823:18  [WebAssembly.instantiate]  Same sites as dotnet.native.js/dotnet.runtime.js (Module argument or unreachable Emscripten fallback), inlined in the bundle.
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:7305:28  [WebAssembly.instantiate]  Same sites as dotnet.native.js/dotnet.runtime.js (Module argument or unreachable Emscripten fallback), inlined in the bundle.
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:7317:53  [instantiateStreaming]  Guarded by !ENVIRONMENT_IS_SHELL (see dotnet.native.js).
ACCEPTED .cloudflare/output/v1/workers/default/bundle/index.js:10807:18  [new-WebAssembly.Module]  convertJsFunctionToWasm (see dotnet.native.js).
cfw-scan: 1 file(s) scanned, 0 finding(s), 11 accepted (reviewed)
```

Notes on the scanner (review fixes):
- **Allow-list entries are pinned by count.** Each entry in `cfw-scan.allow.json` carries `count`: the number of reviewed sites in that file; if the file is scanned and the number of matches differs, the scan fails with `allow-list-count`. Proof: a second non-literal `import()` appended to a temp copy of `dotnet.js` failed the scan (`allow entry [dynamic-import-nonliteral] "import(" pins 4 site(s) but 5 matched`, exit code 1); the temp copy was removed and the real tree scans clean.
- **Comments are stripped by a tokenizer** (strings, template literals with nested `${}`, regex literals, `//` and block comments) instead of the old ` // ` line heuristic, which could hide real code after a string containing ` // `. If the tokenizer loses sync (unterminated string/regex/comment) the file produces a `scan-error` finding. 7 unit tests in `spikes/shared/test/cfw-scan.test.mjs` (`npm test` in `spikes/shared`) cover these cases, including `var s = "a // b"; eval(x);` (now a finding).
- **Bug found while producing this evidence:** when run through the npm `bin` symlink (`npm run scan`, `npm run scan:bundle`) `cfw-scan` printed nothing and exited 0, because its "run main when executed directly" guard compared `argv[1]` (the symlink) with the real file path. Earlier evidence in this document was produced by running `node ../shared/cli/cfw-scan.mjs` directly, which was unaffected. Fixed with `realpathSync`; the outputs above are from the fixed bin.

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
- Startup Time single samples: (a) 14–41 ms across all release deploys (26, 16, 14, 15, 17, 24, 16, 41, 31), (b)/(c) 24 and 27 ms: inside the (a) spread, so no conclusion.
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
- Local and deployed: **allowed** (193 exports, no error); deploy accepted, Startup Time 24 ms (Lazy: 14–41 ms, so no measurable cost either way; the clock is frozen, so the instance cost itself reads 0).
- **Not adoptable**: the instance needs the real imports, which the Emscripten glue builds only inside `create()`, which needs `setTimeout`. No further synchronous step exists in the stock loader, so the "furthest synchronous step" is the stub instance. Without a loader patch that moves the timer out of the module-scope path, partial-eager gives no benefit.

Recommendation (DEC-15): **keep Lazy as the default; reject Eager; do not pursue partial-eager** unless S2 shows `WebAssembly.instantiate(module, imports)` dominating first-request cost (it would then need a loader patch to drive `create()` synchronously up to the point where it needs a timer).

## 4d. Debug flavour (shows 4, DEC-50)

Variant `debug`: `dotnet publish -c Debug`, runtime JS left unpatched (P3/P4 skipped) to see what the scan reports; P1/P2/P5/P6 still applied.
- Files: `dotnet.runtime.js` is **byte-identical** to the Release one (cmp); `dotnet.native.js` and `dotnet.native.wasm` differ slightly (wasm 1,545,641 vs 1,565,473 bytes); Debug also ships `Microsoft.DotNet.HotReload.WebAssembly.Browser` (5 assemblies). There is no `cspPolicy` string anywhere in the runtime or loader JS, so there is nothing to set.
- `cfw-scan` on the Debug stage (no allow file): 16 findings = the 11 sites the Release scan accepts (4 in `dotnet.js`, 3 in `dotnet.native.js`, 2 in `dotnet.runtime.js`, 2 audit-only `import()` lines in `prelude.mjs`, each pinned by count in `cfw-scan.allow.json`) **plus 5 runtime-JS sites that the Release stage patches away**: `new Function("proxy", …)` (debugger proxy; 2 hits, `new-Function` and `Function-call`) and the 3 jiterpreter `new WebAssembly.Module` sites. No `invoke-cs`/`invoke-js` `new Function` exists in this runtime pack (grep for `Function` in `dotnet.runtime.js`: only the debugger proxy), so the premise of DEC-50 about Debug-gated interop `new Function` does **not** hold for the 11.0.0 pack.
- Local workerd: accepts it; hello and all eight interop checks pass (200). Deployed as `cfnet-s1-debug` behind its own Access app/policies: accepted (Startup Time 15 ms, upload 3319.79 / 1196.06 KiB = +157 / +62 KiB vs Release), unauthenticated 302 to Access, service token 200, hello and interop 200. Torn down by name afterwards: Worker, custom domain, Access app, both policies verified gone.
- Conclusion: Debug works on workerd unpatched for the paths exercised because the debugger-proxy `new Function` is never called; that dead code would still fail `cfw-scan`, so deploys should keep using Release (+P3/P4).

## 4e. Webcil vs `.bin` (exit criterion 7, DEC-17, DEC-29)

Variants built from identical C# (MSBuild `-p:S1Webcil=true` vs default), staged by `scripts/stage.mjs` (`--webcil`): the Webcil `.wasm` assemblies are imported by Wrangler as `WebAssembly.Module` (CompiledWasm rule), and `worker/webcil.mjs` instantiates each wrapper (no compile from bytes: wrapper imports `webcil.memory`, exports `getWebcilSize`/`getWebcilPayload`) and copies the payload into an ArrayBuffer for the managed runtime. The native runtime accepted the raw Webcil payload. `node scripts/bench.mjs <variant>` = 4 fresh local `cf dev` isolates + 3 `cf deploy` runs on a throwaway Worker (`cfnet-s1-var`), all through the Access harness.

| Metric | `.bin` (Data) | Webcil `.wasm` (CompiledWasm) |
|---|---|---|
| Upload (raw / gzip), `cf deploy` | 3170.00 / 1137.49 KiB | 3169.83 / 1137.61 KiB |
| Publish total, pre-chunk-C source (raw / gzip) | 3,169,516 / 1,157,391 B | 3,168,734 / 1,157,304 B |
| Deploy accepted / hello served | yes / yes | yes / yes |
| `cf deploy` wall time, 3 runs | 16.7, 15.9, 15.3 s | 16.6, 15.8, 17.2 s |
| …of which "Uploaded" phase | 8.9, 8.3, 8.5 s | 8.1, 8.9, 10.1 s |
| Worker Startup Time, 3 deploys | 16, 41, 31 ms (median 31) | 26, 38, 26 ms (median 26) |
| Local first-request init (`/_diag initMs`), 4 isolates | 50, 48, 61, 61 ms | 50, 60, 48, 63 ms |

**DEC-17 rule applied:** Webcil costs less startup only if it beats `.bin`. It does not: sizes are identical (Webcil is the same payload in a thin wrapper), deploy and upload times are within noise, Startup Time medians differ by 5 ms with overlapping ranges (single samples), local init is indistinguishable. Webcil also needs a JS unwrap step per assembly and a second code path. **Result: keep `WasmEnableWebcil=false` and `.bin` Data imports (DEC-17, DEC-29 confirmed).** The dozens-of-wrappers deploy-validation concern did not materialise at 4 assemblies; with many assemblies the wrapper count could matter, which this test does not cover.

## 4f. Per-component size and BCL closure (exit criterion 7, DEC-33, §5.2)

`node scripts/size-matrix.mjs` publishes each variant to `dotnet/out/<variant>` and measures every file (raw / gzip -9 / brotli); results in `results/size-<variant>.json` (tracked; build output stays in the ignored `out/` and `dotnet/out/`). All numbers are Release, trimmed (`TrimMode=full`), invariant globalization, Mono; the matrix was run before the leak-test C# was added, so absolute totals are ~7 KiB below the final deployed bundle.

Hello baseline (publish `_framework`, 8 files):

| Component | Raw | gzip | brotli |
|---|---:|---:|---:|
| `dotnet.native.wasm` (relinked) | 1,565,665 | 584,503 | 467,373 |
| `System.Private.CoreLib` | 1,108,480 | 425,742 | 354,948 |
| `dotnet.runtime.js` | 197,545 | 56,756 | 47,485 |
| `dotnet.native.js` | 187,613 | 46,597 | 39,128 |
| `dotnet.js` (loader) | 41,093 | 12,785 | 11,507 |
| `System.Runtime.InteropServices.JavaScript` | 37,376 | 16,824 | 14,757 |
| `HelloWorker` (app) | 17,408 | 7,425 | 6,495 |
| `System.Console` | 14,336 | 6,759 | 5,995 |
| **Total** | **3,169,516** | **1,157,391** | **947,688** |

Deltas over hello (each variant adds one API family via `Extras.cs`; "pulls in" = assemblies that appear):

| Addition | Δ raw | Δ gzip | Δ brotli | Assemblies pulled in (raw) | Notes |
|---|---:|---:|---:|---|---|
| `HttpStatusCode` | +8,495 | +3,350 | +2,904 | `System.Net.Primitives` 7,680 | **0.5 % of DEC-33's 30 KiB threshold: well under** (8.3 KiB raw, 3.3 KiB gzip) |
| `Uri` parsing | +117,536 | +43,526 | +37,332 | `System.Private.Uri` 60,416; CoreLib +56,320 | |
| `System.Text.Json` source-gen, one record | +409,266 | +135,855 | +110,755 | `System.Text.Json` 130,560; `Encodings.Web` 29,696; `System.Memory` 11,776; `System.IO.Pipelines` 6,144; CoreLib +220,672; app +8,704 | the large one (DEC-11 / S9) |
| `System.Collections` types (Stack, Queue, SortedSet, LinkedList) | +15,136 | +6,980 | +6,272 | `System.Collections` 14,336 | `Dictionary`/`HashSet`/`List` live in CoreLib: free |
| `System.Linq` (Where/Select/Sum/GroupBy/OrderBy) | +65,277 | +21,574 | +17,560 | `System.Linq` 31,744; CoreLib +31,744 | |
| all of the above | +559,902 | +199,485 | +167,271 | 12 assemblies total | |

Note the trimmer keeps more of CoreLib as APIs are added (CoreLib grows by 56 KB for Uri, 221 KB for JSON), so the "assembly size" alone understates the cost.

**Why `System.Console` ships, and whether it can go:** it is referenced only by `Program.cs` (`Console.WriteLine("HelloWorker: Main ran")`). With `-p:S1NoConsole=true` (entry point without Console) the assembly disappears: **−27,459 B raw / −12,101 B gzip total** (Console 14,336 + CoreLib −12,288 + app/loader). So it can be dropped, provided user/template code and the logging bridge do not use `System.Console`; the SDK template's `Program.cs` should avoid it.

## 4g. InvariantGlobalization and relink (DEC-48 impact)

Measured with `size-matrix.mjs` (publish output) and `bench.mjs` (staged Worker, ICU variants ship a single shard, `icudt_EFIGS.dat` renamed `.bin`, Data rule):

| Variant | Native build | `dotnet.native.wasm` raw / gzip | Extra data | Upload (raw / gzip) | Startup Time (3 deploys) | Local init | Hello |
|---|---|---:|---|---|---|---|---|
| (a) `InvariantGlobalization=true` (S1 default) | **relinked** (needs `wasm-tools`) | 1,565,665 / 584,503 | none | 3170.00 / 1137.49 KiB | 16, 41, 31 ms | 48–61 ms | works |
| (b) `InvariantGlobalization=false`, `WasmBuildNative=false` | **prebuilt**, no relink (`relinked=false`) | 3,150,989 / 1,228,631 | `icudt_EFIGS` 621,712 / 210,082 (publish also emits `icudt_CJK` 1,035,792 and `icudt_no_CJK` 1,222,208) | **5456.91 / 2020.93 KiB** | 21, 25, 28 ms | 53–59 ms | works |
| (b′) as (b) + `HybridGlobalization=true` | prebuilt | identical to (b) (+45 B total) | same | 5456.96 / 2020.95 KiB | 21, 22, 20 ms | 46–60 ms | works |
| (b″) ICU, relinked (`InvariantGlobalization=false` without `WasmBuildNative=false`) | relinked (publish relinks by default) | 3,011,978 / 1,157,167 | all 3 shards in publish | publish total 7.6 MB raw / 2.68 MB gzip (3 shards) | not deployed | | not run |
| (c) "relink with ICU excluded" | there is **no separate property**: `InvariantGlobalization=true` is it (it passes `-DINVARIANT_GLOBALIZATION=1`; the linker drops ICU although the link line lists `libicu*.a`) | = (a) | | = (a) | | | = (a) |

Findings:
- `InvariantGlobalization=true` **requires** the relink (`WasmApp.Common.targets`: "WasmBuildNative is required because InvariantGlobalization=true"); the relink took 8.7–11.8 s per publish in the `size-matrix.mjs` runs (incremental: native C objects and Emscripten caches already warm from the first build; the first-ever publish on this machine took ~24 s, see §6) and needs the `wasm-tools` workload (also needed for any heap-link flag, DEC-48).
- ICU without a relink works (`WasmBuildNative=false`) but costs **+2287 KiB raw / +883 KiB gzip** in the upload (native wasm +1.59 MB, CoreLib +0.12 MB, ICU data +0.62 MB) and gives no measurable startup change (single-digit-ms differences, within noise).
- `HybridGlobalization` had no effect on the shipped files or sizes in 11.0.0; hello works under it; culture-dependent behaviour was **not** exercised.
- The prebuilt runtime's `dotnet.native.js` is a different (minified) glue than the relinked one (121,973 vs 187,613 B): stage patches P6/P8 had to accept both shapes (the P6 match-count assertion fired on the first ICU build).
- ICU variants need `.dat` files treated as Data: the stager renames them `.bin`.

**wasm-tools verdict:** it is a prerequisite **only because we default to `InvariantGlobalization=true`** (smallest upload); with ICU (`WasmBuildNative=false`) it is not needed, at +2.3 MB raw / +0.88 MB gzip. The spec's assumption that the default build uses the prebuilt runtime without `wasm-tools` does not hold; either the template requires `wasm-tools` (recommended; saves 0.88 MB gzip, which matters against the 3 MB Free-plan gzip limit) or defaults to the ICU/prebuilt path.

## 4h. Handle release / `FinalizationRegistry` (exit criterion 8, TR-2)

Test (`Leak` class in `Program.cs`, host side in `worker/host.mjs`, driver `scripts/leak-test.mjs`): each `GET /leak/churn?n=50&dispose=0|1` makes 50 iterations of: `[JSImport]` returns a JS object (C# `JSObject` proxy, reads a property), and a managed callback (`Action<int>`, a JS function proxy holding a GC handle) is passed to JS, invoked and dropped; `dispose=1` calls `JSObject.Dispose()` explicitly. The host additionally watches every created JS object with its own `FinalizationRegistry` (`finalized` counter). Samples every 10 000 requests: linear memory (`Module.HEAPU8.byteLength`), managed heap (`GC.GetTotalMemory(false)`), GC counts, workerd process RSS (`ps`, JS-heap proxy, local only). 16 concurrent clients, 0 failures in all runs.

**Local, `cf dev` (workerd 2026-11-23), 100 000 requests = 5 000 000 JS proxies + 5 000 000 callbacks each, ~54 s per run:**

| Requests | Implicit (no Dispose): linear MB / managed MB / RSS MB / host finalized | Explicit `Dispose`: linear MB / managed MB / RSS MB / host finalized |
|---:|---|---|
| 0 | 32 / 4.0 / 217 / 0 | 32 / 4.0 / 215 / 0 |
| 10 000 | 79.8 / 24.3 / 560 / 466,235 of 514,700 | 46.1 / 15.3 / 529 / 510,099 of 510,550 |
| 20 000 | 79.8 / 21.9 / 639 / 979,174 | 66.5 / 13.7 / 605 / 994,149 |
| 40 000 | 95.8 / 10.4 / 672 / 1,983,240 | 66.5 / 6.6 / 623 / 1,986,350 |
| 60 000 | 95.8 / 21.5 / 676 / 2,966,118 | 79.8 / 21.7 / 652 / 2,997,299 |
| 80 000 | 95.8 / 15.3 / 679 / 3,931,085 | 79.8 / 13.9 / 640 / 4,006,900 |
| 100 000 | 95.8 / 21.1 / 682 / 4,963,742 of 5,000,000 | 79.8 / 4.8 / 654 / 4,981,950 of 5,000,000 |
| after forced `GC.Collect` | 95.8 / 7.3 / 682 | 79.8 / 6.1 / 654 |

- **`FinalizationRegistry` callbacks fire in workerd** (host-side: 99.3 % of dropped JS objects finalised by the end of the implicit run, 99.6 % in the explicit run); the runtime's own handle release rides on the same mechanism.
- **Memory plateaus**: linear memory stops growing after ~40 k requests (95.8 MB implicit, 79.8 MB explicit; the managed heap oscillates 5–25 MB with the GC, gen-2 collections 17 and 8); RSS flat at ~680 / ~650 MB (whole `cf dev` process tree incl. tooling) from 30 k requests on. No leak signature.
- **Observation (one run per arm, not a measured saving):** the explicit-`Dispose` run settled at 79.8 MB linear memory and the implicit run at 95.8 MB. Linear memory grows in coarse steps (32 → 46.1 → 66.5 → 79.8 → 95.8 MB), so the 16 MB gap is a single growth step reached at a different time in each run; with n = 1 per arm it could be run-to-run variation. The RSS difference (~654 vs ~682 MB at the end) is likewise a single comparison. What the data does support is that both arms plateau and that explicit `Dispose` is at least no worse; it remains the sensible default for hot paths on first principles (it frees the JS-side handle immediately), not because of this measurement.
- **Pass/fail rule (added in the review round, `scripts/leak-test.mjs`):** FAIL if linear memory exceeds a ceiling (default 112 MB) or rose across each of the last 4 samples. Applied to the saved samples: implicit run PASS (peak 95.8 MB, flat over the last 4 samples), explicit-`Dispose` run PASS (peak 79.8 MB), a synthetic 32→96 MB series FAILS (`results/leak-*.json` carry the verdict; `node scripts/leak-test.mjs --evaluate results/leak-local-dispose0.json`).
- **Caveat for the 128 MB isolate limit:** under this load (50 live-ish proxies per request, sixteen concurrent) linear memory alone reaches 80–96 MB; JS heap comes on top. Tuning (`MONO_GC_PARAMS`, DEC-48) and per-isolate measurement are S8's job.

**Deployed, `cfnet-s1`, 5 000 requests through the service token (8 concurrent, 24.2 s, 0 failures):** isolate ids observed at the sample points (module-scope `Math.random()` id; `/leak/stats` lands on an arbitrary isolate): `f8a7873e`, `0f00bdb5`, `7e631610`, `683184f1`, `627c3ca2` (5 distinct isolates; requests per isolate at sample time 128–1,590; 5,000 requests fanned out, not pinned to one isolate). Per isolate linear memory 32–38 MB, managed heap 4–10 MB; finalizers fired in the isolate that had run enough requests to trigger a V8 GC (`627c3ca2`: 45,243 of 79,450 dropped objects finalised). The other isolates had served too few requests for a GC. Isolates are therefore **not** long-lived pins: they fan out and each pays its own runtime init (consistent with DEC-41).

## 5. Measurements

Final tree (clean `npm run build`, 2026-11-25), Release, Lazy, `.bin`, invariant globalization, Leak/interop code included:

| Item | Final tree | Chunk A first build (for reference) |
|---|---|---|
| `cf deploy` Total Upload (raw / gzip) | 3170.02 / 1137.50 KiB (`cf deploy --dry-run`); last real deploys of this tree 3170.00 / 1137.49 KiB | 3119.96 / 1116.34 KiB |
| Worker Startup Time (real deploys) | 17, 24 ms; benchmark deploys 16, 41, 31 ms | 26 ms, 16 ms (throwaway second deploy) |
| `cf build` bundle | `index.js` 498,244 B plus module files; `cf workers check`: 3,246,098 B raw / 1,164,371 gzip | 3,194,841 / 1,142,926 |
| `cf workers check` (local profile, not predictive) | startup window 19.9 ms, active 13.6 ms | 19.2 ms, 12.7 ms |
| Local first-request init (`/_diag initMs`, fresh isolate) | 48, 50, 50, 61, 61 ms (release runs in §4e/§4g) | 78 ms (first request wall, chunk A `cf dev`) |
| Deployed first request, external wall time through Access | 215–316 ms (one sample per deploy, one laptop) | not measured |
| Deployed warm repeat, external wall time | 108–132 ms | 84–126 ms |

Per file in `worker/dotnet/` for the final tree (raw / gzip -9 / brotli default):

| File | Raw | gzip | brotli |
|---|---:|---:|---:|
| `dotnet.native.wasm` (relinked, see §6) | 1,566,158 | 584,900 | 467,845 |
| `managed/System.Private.CoreLib.bin` | 1,108,480 | 425,939 | 354,984 |
| `dotnet.runtime.js` (patched) | 197,616 | 56,828 | 47,565 |
| `dotnet.native.js` | 187,873 | 46,715 | 39,223 |
| `dotnet.js` (loader, patched) | 36,331 | 11,448 | 10,295 |
| `managed/System.Runtime.InteropServices.JavaScript.bin` | 38,400 | 17,226 | 15,056 |
| `managed/HelloWorker.bin` (app incl. interop and leak code) | 20,480 | 8,604 | 7,525 |
| `managed/System.Console.bin` | 14,336 | 6,778 | 5,995 |

Four assemblies ship (trimming removed the facades). Webcil is off. Chunk A's table (before interop/leak code and before the diagnostic patches) differed only in `HelloWorker` (6,656 B), `System.Private.CoreLib` (1,087,488 B), `System.Runtime.InteropServices.JavaScript` (34,304 B) and the native/glue sizes (1,565,473 / 187,573 B); the §4f baseline (3,169,516 B) is from that earlier source.

Every Worker Startup Time observed in S1 (single samples, ms): release 26, 16, 14, 15, 17, 24, 16, 41, 31; nodecompat 24; nodecompat-masked 27; partial 24, 24; debug 15; webcil 26, 38, 26; icu 21, 25, 28; hybrid 21, 22, 20; eager 47, 20 (non-serving). Range for the 23 serving deploys: 14–41 ms.

Raw measurement files are tracked in `spikes/S1/results/` (see `results/README.md`).

## 6. Deviations from the spec and why

- **Paths/names (user overrides):** `spikes/S1/`, kept; results in this file.
- **`InvariantGlobalization=true` forces a native relink** (`WasmApp.Common.targets`: "WasmBuildNative is required because InvariantGlobalization=true"); `WasmBuildNative=false` errors. So `dotnet.native.wasm` is linked locally (wasm-tools), not the prebuilt runtime-pack binary. Timing: the very first publish (cold: the four native C sources `pinvoke.c`, `driver.c`, `corebindings.c`, `runtime.c` compiled at ~13 s each plus link) took ~24 s wall; later publishes took 8.7–11.8 s (§4g), presumably with warm native-compile caches (not investigated). The link line still includes the ICU static libs; the resulting wasm is 1.57 MB. Consequence for DEC-48/US-SDK: the "prebuilt runtime, no wasm-tools" assumption does not hold when invariant globalization is on; whether to drop `InvariantGlobalization` (and ship ICU data) is to be decided with S2's size and startup data. **Open.**
- **User `instantiateWasm` not needed** (see §3): the loader's own instantiate path accepts a precompiled Module once P2 is applied.
- **Boot config from the SDK's generated `dotnet.js`** is reused by the stager (text extraction between `/*json-start*/` and `/*json-end*/`), instead of an SDK-emitted asset table; the later packaging task should emit this natively.
- **Hostname:** custom domain, not workers.dev (README explains).
- **Service token via OAuth login:** see Open issues.
- `cf dev` / `cf deploy` work with Wrangler as the delegated builder, with no `wrangler.jsonc` and no module rules: Wrangler's default rules (`.bin` → Data, `.wasm` → CompiledWasm) applied unchanged in the cf-generated config. (That is S5's question; here it simply worked for this layout.)
- `cf-access-policy` needs `domain` ∈ `destinations`; destinations use the bare hostname.

## 7. Decisions affected (final)

| ID | Final status | Evidence |
|---|---|---|
| DEC-03 | **Confirmed with a caveat, text change needed.** The native wasm is imported as `WebAssembly.Module` and never compiled from bytes, but the stock loader needs patches P1/P2 (and the loader's own `instantiate(module, imports)` does the instantiation); a user `instantiateWasm` is **not** used. | §3, §4 |
| DEC-04 | **Confirmed.** Jiterpreter off via the three `--no-jiterpreter-*` runtime options; its `new WebAssembly.Module` sites patched to throw (P4). Nothing compiles at runtime. | §3, §4c |
| DEC-15 | **Lazy is the default; Eager rejected; partial-eager deferred to S2.** | §4c |
| DEC-17 | **Confirmed: Webcil off, `.bin` Data.** Webcil showed no startup, size or deploy-time gain and needs a JS unwrap step. | §4e |
| DEC-29 | **Confirmed**: `.bin` as Data and `.wasm` as CompiledWasm under Wrangler's default rules through `cf`; ICU `.dat` also shipped as `.bin`. S5 still owns the general `cf` module-rule question. | §4e, §4g |
| DEC-33 | **Confirmed: `HttpStatusCode` costs 8.3 KiB raw / 3.3 KiB gzip** (`System.Net.Primitives` 7,680 B), far below the 30 KiB re-decision threshold. | §4f |
| DEC-46 | **Confirmed; fallback proven; recommendation sharpened.** Flags `no_nodejs_compat` + `no_nodejs_compat_v2` keep the loader on the shell path; masking `process` also works; Node compat left on takes the Node path and still initialises, but combining it with the P5/P6 patches fails. Keep flags primary, masking as documented fallback, `CFW2010` warning. | §4b |
| DEC-48 | **Changed (relink assumption).** `InvariantGlobalization=true` forces a native relink and therefore the `wasm-tools` workload; the prebuilt runtime is only usable with ICU (+2.3 MB raw / +0.88 MB gzip). Recommendation: default to invariant + relink and make `wasm-tools` a documented prerequisite; heap-flag decisions remain S8's. | §4g |
| DEC-50 | **Premise corrected.** Release `dotnet.native.js` has no `eval`/`new Function`; the runtime has one `new Function` (debugger proxy) and no Debug-gated interop `new Function`; there is no `cspPolicy`; Debug and Release `dotnet.runtime.js` are identical. Deploys stay on Release because the dead debugger-proxy and jiterpreter sites must be patched out for a clean `cfw-scan` (P3/P4), not because of interop codegen. No `DYNAMIC_EXECUTION` relink needed. | §4d |

Proposed new decisions: the host-shim `waitUntil` timer pump (§1, §4a, proposal 4) and the loader patch step with a match-count diagnostic (proposal 1). See §10.

## 8. Open issues

1. **`spikes/.npmrc` (`install-strategy=linked`) is committed by the user** (`fa56b7a`), not by the agent, because CC Safety Net blocks agents from staging `.npmrc` files (rule `secret.basename.npmrc`). Without the linked strategy npm hoists Wrangler to `spikes/node_modules` and `cf` reports it as not installed; fallback if the file is ever absent: `npm install --install-strategy=linked` in `spikes/`.
2. **`.env` API token cannot manage service tokens** (create returns 403 / code 1010; list returns an empty list). Missing permission: "Access: Service Tokens Write" (and read). The harness uses the developer's `cf auth login` OAuth profile for the token only. For CI the `.env` token needs that permission added; `.env.example` lists "Access: Edit" only.
3. **A brand-new custom hostname is negatively cached by the local resolver and by 1.1.1.1 for minutes** (curl exit 6 / HTTP 0 in the deploy smoke test although the Worker is live). The smoke test waits up to ~2 minutes per check, so `deploy` can take several minutes before it reports. Workaround in the harness (`spike.mjs`, `curlReq`): when 1.1.1.1 has no answer it borrows the address of **another Workers custom domain in the same account**, listed through the API, and pins it with `curl --resolve`. Observed: this works (HTTP 200 for `cfnet-s1-var` via `cfnet-s1`'s address, chunks A and C), whereas pinning to an **unrelated** Cloudflare address (`cloudflare.com`) fails with error 1034. So the earlier statement "pinning to any other IP does not work" applied only to unrelated addresses; the code and this text now agree. After the review rewrite (sibling list from the API instead of hard-coded S1 names) this fallback has **not** been re-exercised live, because nothing is deployed any more; only its logic was reviewed.
4. Invariant globalization forces a relink: measured (§4g); the open decision is the template default (invariant + `wasm-tools` recommended).
5. `convertJsFunctionToWasm` residue in the Emscripten glue (see §4): unreached by S1, to be re-checked wherever `addFunction` can be hit.
6. Teardown was proven on a throwaway deploy (`cfnet-s1tmp`: Worker, custom domain, Access app, both policies verified gone by name; the shared token `cfnet-spikes` kept). `cfnet-s1` was torn down at the end of S1 (§12).
7. Resources remaining after S1: only the service token `cfnet-spikes` (one token; a duplicate created during harness debugging was deleted by id). No Worker, custom domain, Access app or policy remains (§12; independently re-verified with the paginated read-only `spike verify`).
8. **Request linger is a hard requirement for async interop and was only tested for the `fetch` handler** (§4a, proposal 4). Its minimal safe value was tested at 0 ms and 15 ms locally and at 0 ms deployed. Untested: concurrent requests on one isolate (S2/S9), and the `alarm`/`queue`/`scheduled`/DO/Workflow entry points (S2/S5).
9. The deployed `performance.now()`/`Date.now()` do not advance during CPU work, so in-Worker startup timing is unavailable; the cold numbers in this document are external wall times through Access, from one laptop, one sample each.
10. Extra Workers created and removed during S1: `cfnet-s1tmp` (chunk A teardown proof), `cfnet-s1-var` (chunk B: nodecompat, nodecompat-masked, partial, eager versions; chunk C: webcil/icu/hybrid benchmarks) and `cfnet-s1-debug`; all torn down and verified gone by name.
11. Single-sample / small-sample numbers: Startup Time (3 deploys per variant, 14–41 ms spread) and local init (4 isolates) cannot resolve differences below ~10 ms; the Webcil and ICU conclusions are "no measurable difference", not "identical". Culture-dependent behaviour under ICU/Hybrid was not exercised (only hello).
12. The 100 k leak test measured linear memory and RSS locally; the JS heap itself is not observable from inside workerd (no `performance.memory`), so RSS of the whole `cf dev` process tree was the proxy. One run per arm (implicit and explicit `Dispose`): the 16 MB difference between the arms is one coarse growth step and is an observation, not a measured saving (§4h).
13. **The deployed leak run used purely synchronous churn at low per-isolate volume.** Each `GET /leak/churn` ran its 50-iteration loop synchronously in one request, 5 000 requests were spread over several isolates (128–1,590 requests per isolate at sample time), and the samples come from arbitrary isolates, so it cannot show a plateau or leak in a single long-lived isolate. Only the local 100 k run does; it also never mixed the churn with async interop. Its verdict rule for the deployed case is just "no failed requests".
14. Webcil was tested with 4 assemblies; the deploy-validation cost of many CompiledWasm wrappers (DEC-17's original concern) is not covered.
15. `leak-test.mjs` now has a pass/fail rule (linear memory above a ceiling, default 112 MB, or still rising across the last 4 samples, fails); it was applied to the saved local samples after the fact (both arms PASS; a synthetic growing series FAILS), not at run time, because the 100 k runs were not repeated for this review.

## 9. Answers: what the spike shows us (§12.1 items 1–8)

1. **Stock loader without compile-from-bytes?** No, not unmodified. The loader's feature probe compiles a tiny module from bytes, and its native-wasm step uses `compileStreaming`/`new WebAssembly.Module(bytes)`/`WebAssembly.compile`. Patches P1 (probe → `WebAssembly.validate`) and P2 (require an already-compiled `WebAssembly.Module`) make it accept the imported module, and the runtime's own instantiate path then calls `WebAssembly.instantiate(module, imports)` (allowed). No user `instantiateWasm` is needed.
2. **`cfw-scan` on the real `dotnet.native.js`?** No `eval`/`new Function` in Release `dotnet.native.js`; its residue is the unreachable Emscripten fallbacks (`instantiateArrayBuffer`, `instantiateStreaming` behind `!ENVIRONMENT_IS_SHELL`, `convertJsFunctionToWasm`/`addFunction`). The runtime JS holds one `new Function` (debugger proxy) and three jiterpreter `new WebAssembly.Module` sites; all patched dead (P3/P4). The decision is **patch, not relink**.
3. **Compat flags vs masked `process`?** Flags put the loader on the shell path (Emscripten sees "worker" because `WorkerGlobalScope` exists, both work). With Node compat on the loader takes the Node path and still initialises; masking restores the shell path; the P5/P6 import-throwing patches must not be combined with Node compat on (`process.exit(1)`). Size and startup are unaffected by the flags.
4. **Release vs Debug, `cspPolicy`?** Debug runs and deploys unpatched on workerd and passes all interop checks, but fails an unpatched scan (debugger proxy + jiterpreter sites). The runtime JS is identical to Release and has no `cspPolicy` and no Debug-gated interop `new Function`, so DEC-50's premise was wrong; deploys stay on Release.
5. **Global-scope audit, Eager/partial-eager?** Init needs `setTimeout(0)`, `Date.now` (~41×) and `performance.now` (~8×) and nothing else (no random, no fetch, no dynamic import). The clock reads 0 at module scope; deployed in-Worker timers do not advance during compute. Eager fails (setTimeout disallowed in global scope; the memoised promise cannot cross requests; the deploy itself is accepted). A stub `WebAssembly.Instance` is allowed at module scope but cannot be adopted by the runtime (no measurable benefit). Lazy is the answer.
6. **Webcil vs `.bin`?** Equal size, deploy time, Startup Time and local init within noise; Webcil costs an unwrap step. Keep `.bin` (§4e).
7. **Per-component size and BCL closure?** Hello is 3.17 MB raw / 1.14 MB gzip (native wasm 1.57 MB, CoreLib 1.11 MB, runtime JS 0.43 MB). `HttpStatusCode` +8.3 KiB raw; `Uri` +117 KB; `System.Text.Json` source-gen +409 KB (the heavy one); `System.Collections` types +15 KB; `Linq` +65 KB; `System.Console` (ships only because `Program.cs` uses it) −27 KB if dropped. ICU adds 2.3 MB raw; invariant needs the relink.
8. **Handle release in workerd?** Yes. `FinalizationRegistry` callbacks fire; 100 k requests (5 M proxies, 5 M callbacks) plateau at ~96 MB linear memory (~80 MB in the explicit-`Dispose` run; one run per arm); 5 k deployed requests across 5 isolates with no failures (§4h). A separate async-interop finding (the timer pump, §4a) is the more important runtime constraint.

## 10. Proposed spec changes (for `02-specification.md`; not applied: specs 00–03 are under another change)

1. **§6.1 sketch and DEC-03: no user `instantiateWasm`; the loader patch set becomes a packaging step.** Current: `host.mjs` supplies `instantiateWasm` doing `new WebAssembly.Instance(nativeModule, imports)`; rule 2 mentions "a small build-time transform with checksum assertion". Proposed: the host passes the imported `WebAssembly.Module` as the `dotnetwasm` asset (`buffer`), and the packaging task applies patches **P1–P6 + B1** (§3 table; P7–P9 are diagnostics/audit only) to the runtime pack's `dotnet.js`/`dotnet.runtime.js`/`dotnet.native.js`, each asserting its exact match count; a failed assertion is a **CFW diagnostic** (build error naming the patch and file), not a silent skip. Evidence: patch assertions fired when the prebuilt (non-relinked) `dotnet.native.js` had a different, minified shape (P6/P8 regexes had to accept both), proving drift will happen on runtime upgrades.
2. **DEC-50: the premise was wrong.** Current: "the runtime JS uses `new Function` only in Debug-gated invoke paths, which fall back via `cspPolicy`; Debug configuration still works thanks to that fallback". Proposed: in 11.0.0 the runtime JS has a single `new Function` (the debugger proxy), no Debug-gated interop `new Function`, no `cspPolicy` option, and Debug/Release `dotnet.runtime.js` are byte-identical. Release is still the deploy flavour, because dead debugger-proxy and jiterpreter codegen sites (3×`new WebAssembly.Module`) must be patched (P3/P4) for a clean `cfw-scan`. Evidence: §4d.
3. **DEC-48 and the relink.** Current: prebuilt runtime, `wasm-tools` only if heap flags are set. Proposed: `InvariantGlobalization=true` (the size-optimal default) forces `WasmBuildNative` and therefore the `wasm-tools` workload; list `wasm-tools` as a template prerequisite (diagnostic when missing); the prebuilt path exists only with ICU (`InvariantGlobalization=false`, `WasmBuildNative=false`): +2.3 MB raw / +0.88 MB gzip, shipped as one `icudt_*.dat` renamed `.bin`. Evidence: §4g.
4. **§6.1 host-shim requirement: the `waitUntil` timer pump.** Current: nothing. Proposed: the generated `fetch` entry must, in a `finally` block after the handler, call `ctx.waitUntil(new Promise(r => setTimeout(r, 0)))` so Mono's zero-delay background-exec/timer timeouts fire before the request context ends. Without it the second and later requests that need a .NET continuation hang ("Worker's code had hung and would never generate a response"). **Scope of the evidence: only the `fetch` handler was tested** (local and deployed). For `alarm`, `queue`, `scheduled` and DO/Workflow entries the same behaviour is **expected but unverified; verify in S2/S5** before making the requirement unconditional there. Add test **WT-ASYNC-SEQ**: ≥ 5 sequential async interop requests on one isolate, for each entry kind as it is implemented. Evidence: §4a (reproduced and fixed, local and deployed; a `waitUntil` started before the handler does not work; a runtime patch of the `Sa` guard was unnecessary).
5. **NFR / measurement methodology (S2, S8, DEC-34/DEC-37):** deployed `performance.now()` and `Date.now()` do not advance during CPU work and read 0 at module scope; in-Worker timing (`initMs`, `handlerMs`) reads 0. Proposed: PT-COLD, PT-START, S2 and S8 must use Workers Logs / Observability CPU and wall time, deploy-reported `startup_time_ms`, and external wall time, never in-Worker clocks. Evidence: §4c.
6. **DEC-15: Eager is rejected, not "allowed if S1/S2 prove".** Current: Eager opt-in allowed if init avoids `setTimeout` etc. Proposed: the runtime init necessarily calls `setTimeout(0)` (loader `create()`), which workerd forbids in global scope; the memoised promise also cannot cross requests (`handle_cross_request_promise_resolution`). Remove `CloudflareStartup=Eager` for the POC; keep Lazy; record partial-eager (stub `WebAssembly.Instance` at module scope is allowed but not adoptable) as an S2 item with a loader-patch precondition. Evidence: §4c.
7. **Deployment note (§ on `cf deploy`/templates and ET-* tests): custom domain + Access in the same script.** Proposed text: a Worker on a custom domain without its own Access application falls under the account's default deny and answers error 1050; deploy scripts must reconcile the Access application and policies first (`cf-access-policy apply`), then `cf deploy`; use a custom domain `<worker>.<domain>` with `workersDev: false`, not workers.dev; automated verification uses an Access service token. A brand-new hostname is negatively cached for minutes by resolvers (curl exit 6 / HTTP 0). Evidence: `spikes/shared/README.md`.
8. **`.env.example` / token permissions:** the repo-root API token needs **"Access: Service Tokens Write"** (and read) in addition to "Access: Apps and Policies" to create the shared `cfnet-spikes` token (403 / code 1010 on create and an empty list on read otherwise). The harness currently falls back to the developer's `cf` OAuth profile. Add the permission to `.env.example`.
9. **Repo layout (§4.1) / ignore quirk:** the root `.gitignore` pattern `bin/` ignored `spikes/shared/bin`, forcing `git add -f`. Done in this chunk: renamed to `spikes/shared/cli/`. Proposed spec text: executable helper folders are named `cli/` (or the pattern is anchored `/bin/`), and §4.1 lists `spikes/shared/cli/`.
10. **DEC-46 / §6.1 rule 5:** keep flags + `CFW2010`, but correct the claim "the loader would take Node code paths and fail": with Node compat on the loader does take the Node paths and **still initialises** here (Emscripten sees both worker and node); what fails is combining Node compat with the P5/P6 import-throwing patches. P5/P6 are needed only because Wrangler's bundler resolves literal `import("process"/"fs"/"url"/"node:module")` when Node compat is off. Evidence: §4b.
11. **DEC-17:** replace "Provisional; S1" with Settled: Webcil stays off, `.bin` Data (equal size/time, extra unwrap step). §4e.
12. **DEC-33 and §5.2:** `HttpStatusCode` measured at 8.3 KiB raw / 3.3 KiB gzip (< 30 KiB): confirm DEC-33. Replace the §5.2 size estimates with the measured table: hello 3.17 MB raw / 1.14 MB gzip (native wasm 1.57 MB, CoreLib 1.11 MB, runtime JS 0.43 MB); `Uri` +117 KB, `System.Text.Json` source-gen +409 KB, `Linq` +65 KB, `System.Collections` +15 KB. Evidence: §4f.
13. **`System.Console` and the template `Program.cs`:** `System.Console` ships only when referenced (27 KB raw saved without it); the template and the logging bridge must not reference it. §4f.
14. **TR-2 / handle policy (§6.3, §7):** `FinalizationRegistry` works and memory plateaus at 100 k requests; document explicit `Dispose` as the recommended pattern for hot-path proxies on first principles; the measured plateaus (79.8 MB with, 95.8 MB without, one run per arm, coarse 16 MB growth steps) are an observation, not evidence of a saving. §4h.
15. **DEC-41 support (thin evidence):** the 5 k deployed run saw 5 distinct isolate ids, but only at the 6 sample points (`/leak/stats` lands on an arbitrary isolate; ids are module-scope `Math.random()` values), so it shows fan-out, not isolate lifetime or reuse rates. It does not contradict DEC-41, and it should not be cited as a measurement of it; S2 owns the real isolate/cold-start statistics. §4h.

## 11. Inputs for S2 / S3 / S5 / S8 / S9

Reuse from S1 and `spikes/shared` (commands run from the spike directory; `cd spikes && npm install` once; `.npmrc` sets the linked install strategy):

- **All spikes:** copy `spikes/S1/{spike.json,cloudflare.config.ts,access.config.ts}` and change the worker name to `cfnet-<spike>`; deploy with `npx spike deploy`, request with `npx spike req [--path /x] [--noauth]`, tear down with `npx spike teardown`, and check read-only at any time with `npx spike verify` (complete paginated listings; exit 1 if anything still exists). Variants: `SPIKE_WORKER=cfnet-<spike>-<variant> npx spike deploy|teardown`. `curl -H @spikes/.secrets/access-headers.txt https://cfnet-<spike>.<domain>/` and `hyperfine` work with the same header file. The service token `cfnet-spikes` exists and is reused (`--rotate-token` re-creates it).
- **S2 (startup / cold start):** use `scripts/stage.mjs` + `worker/host.mjs` + `worker/index.mjs` as the host; Lazy is settled. Measure with Workers Logs/Observability CPU+wall and deploy `startup_time_ms` (in-Worker clocks read 0). `node scripts/bench.mjs <variant> --local N --deploys M` gives `cf deploy` timing, Startup Time, local init (written to `results/bench-<variant>.json`). Open for S2: partial-eager with a loader patch, ICU vs invariant startup, AOT. First-request cold wall (through Access) ~215–316 ms in S1, one sample each, from one laptop.
- **S3 (project shape):** the csproj switches (`S1Invariant`, `S1Webcil`, `S1Extra`, `S1NoConsole`) and the `dotnet publish -o`/`BaseIntermediateOutputPath` pattern in `scripts/size-matrix.mjs` show how to publish variants side by side; the wrapper SDK must reproduce the properties in `HelloWorker.csproj` and the `dotnet/obj*`/`out/**` default-glob exclusions.
- **S5 (`cf` project / delegated build):** `cloudflare.config.ts` with `no_nodejs_compat*`, `workersDev:false`, `domains`; Wrangler's default module rules handled `.bin` Data, `.wasm` CompiledWasm unchanged under `cf dev`/`cf deploy`; `cf` cannot find a hoisted Wrangler (use the linked install strategy).
- **S8 (memory/heap):** `scripts/leak-test.mjs --target local|deployed --requests N --dispose 0|1` and the `/leak/stats` route sample linear memory, managed heap and finalizer counts; 100 k requests plateau at 80–96 MB linear memory, so the 128 MB limit needs `MONO_GC_PARAMS` work (DEC-48). `EmccInitialHeapSize` needs the relink path (`wasm-tools`).
- **S9 (JSON/serialisation):** `System.Text.Json` source-gen costs +409 KB raw / +136 KB gzip over hello (`size-matrix.mjs json`); `/interop/bytes` shows `byte[]`/`ArraySegment` marshalling.
- **Everyone:** run `npm run build` (publish + stage + `cfw-scan` with the reviewed allow file) before `cf dev`; `node scripts/probe.mjs <variant>` for a local pass/fail of one variant.

## 12. Teardown (end of S1)

`npx spike teardown` for `cfnet-s1` (Worker deleted first, then Access removed, then verified by exact name via the API; the shared service token kept):

```
$ cf workers delete cfnet-s1 --force
$ cf-access-policy remove -c access.config.ts --env-file <repo .env> --yes
delete    application cfnet-s1
delete    policy cfnet-s1-admin
delete    policy cfnet-s1-service
verify: worker cfnet-s1: gone
verify: access app cfnet-s1: gone
verify: access policies cfnet-s1-*: gone
verify: custom domain cfnet-s1.cfapps.uk: gone
verify: shared service token cfnet-spikes: kept by design (local secret file present)
```

(That teardown ran with the first version of the verification, which read single pages. Review fix: the verification now lists Workers, Access apps, Access policies and Workers custom domains completely, following pages, and is available read-only as `spike verify`. Re-run against the account with nothing deployed:)

```
== verify (read-only) cfnet-s1
verify: worker cfnet-s1: gone (workers 0 listed over 1 page(s))
verify: access app cfnet-s1: gone (apps 0 listed over 1 page(s))
verify: access policies cfnet-s1-admin/-service: gone (policies 0 listed over 1 page(s))
verify: custom domain cfnet-s1.cfapps.uk: gone (domains 0 listed over 1 page(s))
verify: shared service token cfnet-spikes: present, kept by design (local secret file present)
== verify (read-only) cfnet-s1-var
verify: worker cfnet-s1-var: gone (workers 0 listed over 1 page(s))
verify: access app cfnet-s1-var: gone (apps 0 listed over 1 page(s))
verify: access policies cfnet-s1-var-admin/-service: gone (policies 0 listed over 1 page(s))
verify: custom domain cfnet-s1-var.cfapps.uk: gone (domains 0 listed over 1 page(s))
verify: shared service token cfnet-spikes: present, kept by design (local secret file present)
== verify (read-only) cfnet-s1-debug
verify: worker cfnet-s1-debug: gone (workers 0 listed over 1 page(s))
verify: access app cfnet-s1-debug: gone (apps 0 listed over 1 page(s))
verify: access policies cfnet-s1-debug-admin/-service: gone (policies 0 listed over 1 page(s))
verify: custom domain cfnet-s1-debug.cfapps.uk: gone (domains 0 listed over 1 page(s))
verify: shared service token cfnet-spikes: present, kept by design (local secret file present)
```

The pagination walk is proven by unit tests with a stubbed API (3 pages; no `result_info`; an endpoint that ignores paging; a failing page aborts the listing instead of reporting "gone"); the live listings here are empty (0 items, 1 page each), so this run shows that the new verification works against the real API, not that it handled a multi-page listing in production.

Independent account listing afterwards: Workers `[]`, Access apps `[]`, Access policies `[]`, Workers custom domains `[]`; service tokens: `cfnet-spikes` only. The throwaway `cfnet-s1-var` (chunk C benchmarks; Worker, custom domain, Access app and both policies) was torn down and verified gone the same way earlier in this chunk; `cfnet-s1-debug`/`cfnet-s1-var` from chunk B likewise.
