# Spike S1 result: Loader on workerd

Spec: `02-specification.md` §12.1. Code: `spikes/S1/` (kept, not throwaway) and `spikes/shared/`.

## 1. Summary / status

**Chunk A of 3 done.** A .NET 11 `browser-wasm` hello world runs in workerd through a hand-written host shim, locally under `cf dev` and deployed to the test account behind a Cloudflare Access application. `GET /` returns a string computed in C#.

- The stock `dotnet.js` loader could **not** be used unmodified, but a small publish-time patch set (7 patches, each asserting its match count) is enough. No relink with `-sDYNAMIC_EXECUTION=0` was needed.
- Deploy accepted: no codegen error, no 10021. Worker Startup Time 26 ms (first deploy), 16 ms (throwaway second deploy).
- Chunks B and C items are **pending** (see §4).
- `cfnet-s1` is left deployed for chunks B and C.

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
| B1 | boot config | `resolvedUrl: X` → `buffer: X, resolvedUrl: "bundle://X"` | assemblies supplied as ArrayBuffers (loader still wants a string `resolvedUrl`) |

Other facts about the loader (observed): the SDK's bundler-friendly `dotnet.js` imports `.wasm`/`.dll` and passes them as URLs (`fetch`), so it does not work in workerd as emitted; the publish-root `dotnet.js` (template) plus our own import list does. The runtime's own `instantiateWasm` hook instantiates the precompiled module, so we did **not** need to supply our own `instantiateWasm`; the spec's sketch (user `instantiateWasm` + `new WebAssembly.Instance`) was not used. `.withExitOnUnhandledError` does not exist in this loader's builder API.

## 4. Results per S1 exit criterion

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 1 | `GET /` returns a string computed in C# | **Done** | local and deployed, below |
| 2 | `cfw-scan` finds no forbidden constructs (or patch removes them) | **Done (with reviewed residue)** | unpatched output of the 4 JS files has 20 findings (after removing comment/false-positive matches); after patches P1–P6: 0 unreviewed, 9 reviewed-and-accepted sites (not reachable, reasons in `cfw-scan.allow.json`). Same result on the Wrangler bundle (`cf build` output). |
| 3 | Deploy accepted, no codegen error, no 10021 | **Done** | `cf deploy` OK, `Worker Startup Time: 26 ms` |
| 4 | JSExport async, JSImport round trips | pending (chunk B) | |
| 5 | Node compat off works, loader on shell path | **Partly**: flags work in workerd (hello runs locally and deployed with `no_nodejs_compat*`). Masking fallback and comparison with Node compat on pending (chunk B). | |
| 6 | Global-scope audit; Lazy proven to deploy | **Lazy proven to deploy** (done). Audit report, Eager/partial-eager pending (chunk B). | |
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
| DEC-15 | **Lazy proven to deploy and serve.** Eager/partial-eager: pending (chunk B). |
| DEC-17 | pending (chunk C) |
| DEC-29 | **Confirmed for `.bin` Data and `.wasm` CompiledWasm** under Wrangler defaults via `cf` (module rules not exposed by `cf` were not needed); S5 still owns the general case. |
| DEC-46 | **Flags confirmed:** hello runs with `no_nodejs_compat` + `no_nodejs_compat_v2`, compat date 2026-11-17. Masking fallback pending (chunk B). Note: Wrangler's bundler needs P5/P6 even with Node compat off, because it resolves literal `import("process")`. |
| DEC-50 | **Confirmed for hello world:** Release `dotnet.native.js` has no `eval`/`new Function`; `new Function` exists only in the runtime debugger proxy (P3). No relink for `DYNAMIC_EXECUTION` needed. |

No new decisions are proposed from chunk A, but the InvariantGlobalization relink note above affects DEC-48.

## 8. Open issues

0. **`spikes/.npmrc` (`install-strategy=linked`) is not committed**: CC Safety Net blocks staging `.npmrc` files (rule `secret.basename.npmrc`). On a fresh clone run `npm install --install-strategy=linked` in `spikes/` (documented in `spikes/shared/README.md`); without it npm hoists Wrangler to `spikes/node_modules` and `cf` reports it as not installed. The file exists locally, untracked.

1. **`.env` API token cannot manage service tokens** (create returns 403 / code 1010; list returns an empty list). Missing permission: "Access: Service Tokens Write" (and read). The harness uses the developer's `cf auth login` OAuth profile for the token only. For CI the `.env` token needs that permission added; `.env.example` lists "Access: Edit" only.
2. **A brand-new custom hostname is negatively cached by the local resolver and by 1.1.1.1 for minutes** (curl exit 6 / HTTP 0 in the deploy smoke test although the Worker is live). The smoke test waits up to ~2 minutes per check, so `deploy` can take several minutes before it reports. Pinning to any other Cloudflare IP does not work (error 1034).
3. Invariant globalization forces a relink (see §6).
4. `convertJsFunctionToWasm` residue in the Emscripten glue (see §4).
5. Teardown was proven on a throwaway deploy (`cfnet-s1tmp`: Worker, custom domain, Access app, both policies verified gone by name; the shared token `cfnet-spikes` kept). `cfnet-s1` has **not** been torn down.
6. Deployed resources now: Worker `cfnet-s1`, custom domain `cfnet-s1.cfapps.uk`, Access app `cfnet-s1`, policies `cfnet-s1-service` and `cfnet-s1-admin`, service token `cfnet-spikes` (one token; a duplicate created during harness debugging was deleted by id).
