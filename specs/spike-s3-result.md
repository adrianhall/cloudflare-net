# Spike S3 result: Project shape (DEC-14)

Spec: `02-specification.md` §12.3, DEC-14. Code: `spikes/S3/` (kept). Inputs: S1 (`specs/spike-s1-result.md`), its stager and host shim, reused unmodified.

## 1. Summary / status

**S3 complete on macOS arm64; Linux not run (no .NET SDK image available locally); Windows post-POC; VS Code attach observed up to the "waiting for debugger" point, the attach itself needs the user (§5).**

- A wrapper MSBuild SDK `Cloudflare.Workers.Sdk` **can** sit on `Microsoft.NET.Sdk.WebAssembly`, but **not by merely importing it after pre-setting the RID**. Three extra pieces were needed, each found by a failing build (§4.1): import `Microsoft.NET.Sdk.StaticWebAssets` props/targets ourselves when the RID is the host's; override the values the WebAssembly props force (`SelfContained`, `PublishTrimmed`) and the SDK defaults that "when empty" cannot beat (`OutputType`, `AllowUnsafeBlocks`); and detect the nested-publish re-evaluation (`_WasmIsPublishing`, `WasmBuildingForNestedPublish`) because the WebAssembly SDK empties `_IsPublishing` for it.
- **Candidate A (single Worker Exe, referenced by xUnit v3) works**: `dotnet test` passes from a clean state with no extra steps (5/5), `dotnet publish` produces S1-compatible output that serves `200` under `cf dev`.
- **`_IsPublishing=true` is set by `dotnet publish` but not by `dotnet msbuild -t:Publish`.** On the latter an unguarded project silently publishes for the host RID (no error). Fallback **A′ (`-p:CloudflarePublish=true`) is needed for `dotnet msbuild -t:Publish`**, and the SDK should refuse (CFW3001) when publishing without it. Verified: with A′ the output serves `200`.
- `PublishRuntimeIdentifier` **is ignored when `RuntimeIdentifier` is set** (recalled fact confirmed).
- **Candidate B (Core library + thin Worker) also works**, trivially, with the same wrapper SDK and the same publish matrix.
- **Chosen: Candidate A as the template shape, B documented as the escape hatch** (§7). A relies on three couplings to SDK internals, so `spikes/S3/scripts/run-all.mjs` must be re-run on every .NET SDK update.

## 2. Environment

| Item | Value |
|---|---|
| Host | macOS arm64 |
| .NET SDK | 11.0.100 (`global.json` pins `11.0.100`, `rollForward: latestFeature`); MSBuild 18.12.2; runtime pack `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` 11.0.0; workloads `wasm-tools`, `wasm-experimental` |
| xUnit | `xunit.v3` 4.0.3 (Microsoft.Testing.Platform mode, MTP 2.5.2) |
| `cf` / Wrangler / workerd | `cf` 1.0.0-rc.5 (borrowed from `spikes/S1/node_modules`), same versions as S1 |
| Node | 26.13.1 |
| VS Code | 1.148.0; **C# extension `ms-dotnettools.csharp` 2.160.4 and C# Dev Kit 3.40.215 are installed** (the brief expected the C# extension to be missing) |
| Docker | client + daemon run (29.9.3), but no `mcr.microsoft.com/dotnet/sdk` image is present locally, so Linux was not run (brief: only if cheap/already available) |

## 3. What was built (`spikes/S3/`)

| Path | What |
|---|---|
| `sdk/Cloudflare.Workers.Sdk/` | The wrapper SDK: `Sdk/Sdk.props`, `Sdk/Sdk.targets`, and a pack-only csproj (`PackageType=MSBuildSdk`, version `0.0.1-spike`) |
| `feed/` (git-ignored) | Local NuGet folder feed filled by `node scripts/pack-sdk.mjs` |
| `candidate-a/` | `Orders.Worker` (SDK, `Program.cs`, `OrderHandler.cs`, `[JSExport] Hello.Greet`, one `[JSImport]`), `Orders.Tests` (xUnit v3, references the Worker Exe), `Orders.slnx`, `global.json` (SDK version + `msbuild-sdks` + MTP runner), `NuGet.config`, `.vscode/{launch,tasks,extensions}.json` |
| `candidate-b/` | `Orders.Core` (net11.0 library with `OrderHandler`), `Orders.Worker` (SDK, thin glue, references Core), `Orders.Tests` (references Core only), same support files |
| `probe-pubrid/` | Plain-SDK project used only to test `PublishRuntimeIdentifier` precedence |
| `scripts/pack-sdk.mjs` | Packs the SDK into `feed/` |
| `scripts/serve-probe.mjs` | Stages a publish output with **S1's `scripts/stage.mjs`** (run with the stage dir as cwd), copies S1's `worker/{host,index,prelude,webcil}.mjs` into `.stage/<name>/worker/`, serves it with `cf dev`, probes `GET /` |
| `scripts/run-all.mjs` | Whole matrix from a clean state: clean `bin/obj/.stage/out/feed`, pack, `dotnet test` ×2, publish ×3 paths ×2 candidates, serve ×4. All 13 steps passed in the final run |

### The wrapper SDK (as it ended up)

`Sdk.props`: computes `CloudflarePublish` (true when `_IsPublishing`, `_WasmIsPublishing` or `WasmBuildingForNestedPublish` is true, or when passed explicitly); `RuntimeIdentifier` = `browser-wasm` when publishing, else the host RID (`NETCoreSdkRuntimeIdentifier` is empty at props time; the fallback `RuntimeInformation.RuntimeIdentifier` gives `osx-arm64`); imports StaticWebAssets props when the RID is not `browser-wasm`; imports `Microsoft.NET.Sdk.WebAssembly` props; sets `SelfContained=false`/`PublishTrimmed=false` for host builds; sets `OutputType=Exe`, `AllowUnsafeBlocks`, `Nullable`, `ImplicitUsings`, `NoWarn CA1416`; and the S1 set only when publishing: `UseMonoRuntime`, `WasmEnableThreads=false`, `BlazorWebAssemblyJiterpreter=false`, `InvariantGlobalization=true`, `PublishTrimmed=true`, `TrimMode=full`, `WasmEnableWebcil=false`, `WasmFingerprintAssets=false`, `WasmBundlerFriendlyBootConfig=true`, `WasmFingerprintDotnetJs=false`.
`Sdk.targets`: StaticWebAssets targets (host RID only), WebAssembly targets, a guard target `_CloudflareGuardPublish` that errors with **CFW3001** when `PrepareForPublish` runs and `CloudflarePublish` is not true, and an info target (`-p:CloudflareSdkInfo=true`).
The user's project is two lines of body: `<Project Sdk="Cloudflare.Workers.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>`.

## 4. Results per exit criterion

| # | Criterion (§12.3) | Status | Evidence |
|---|---|---|---|
| 1 | `dotnet test` works with no extra user steps on macOS (Linux where cheap; Windows post-POC) | **Done on macOS** (A: 5/5, B: 3/3). Linux **not run**. Caveat: in the POC the wrapper SDK comes from a local feed, so a fresh clone needs `node scripts/pack-sdk.mjs` once (§4.8) | §4.5, §4.8 |
| 2 | Unit-test debugging works in VS Code (attach via `launch.json`) | **Partly: needs user observation.** The test host pauses and prints its PID; the VS Code attach itself was not driven | §5 |
| 3 | Both publish paths produce S1-compatible output (or A′ for those that do not) | **Done**: `dotnet publish` ok; `dotnet msbuild -t:Publish` needs A′ (and fails loudly without it) | §4.3, §4.4, §4.7 |
| 4 | A chosen candidate is documented | **Done**: A, with B as escape hatch | §7 |

### 4.1 Does the wrapper import cleanly? (question 1)

**Yes, with no warnings once finished, but not as the spec sketch assumed.** Build warnings in the finished state: 0 (the only warning in the whole run is `CA1416` in the test project, §4.6). Getting there took four fixes, each one observed as a failing build:

1. `MSB4057: target "PrepareProjectReferences" does not exist` (Sdk.targets of StaticWebAssets): with a host RID, `Microsoft.NET.Sdk.WebAssembly`'s `Sdk.props` imports StaticWebAssets (and through it `Microsoft.NET.Sdk`) **only for `browser-wasm`**, but its `Sdk.targets` imports the StaticWebAssets targets for every RID except `wasi-wasm`, keyed on `UsingMicrosoftNETSdkStaticWebAssets`. Result: targets without props. Fix: the wrapper imports StaticWebAssets props before, and targets before, the WebAssembly ones when `RuntimeIdentifier != browser-wasm`.
2. `CS0227 unsafe` and `CS5001 no Main`: `OutputType` (Library) and `AllowUnsafeBlocks` (false) are defaulted by the SDK props imported earlier, so a "when empty" default in the wrapper never fires. Fix: set them unconditionally in the wrapper props (the user's project body is evaluated later and can still override).
3. `SelfContained=true` is set unconditionally by the WebAssembly props; on the host that would demand runtime and apphost packs. Fix: reset `SelfContained=false`, `PublishTrimmed=false` when not publishing.
4. `MSB4057: target "WasmNestedPublishApp" does not exist` during `dotnet publish`: the WebAssembly SDK runs the native link in a **nested re-evaluation** of the project with `_IsPublishing=` (emptied), `_WasmIsPublishing=<original>` and `WasmBuildingForNestedPublish=true`. A wrapper that only tests `_IsPublishing` falls back to the host RID in that evaluation. Fix: also test those two.

Plus a minor observation: in host mode `Microsoft.DotNet.HotReload.WebAssembly.Browser.dll`, `wwwroot/` and `*.staticwebassets.*.json` land in the host build output (harmless; could be suppressed with `WasmEnableHotReload=false`, not done).

### 4.2 Does pre-setting `RuntimeIdentifier` restore and build on the host, and still publish `browser-wasm`? (question 2)

**Yes.** Evidence (candidate A, `-p:CloudflareSdkInfo=true`):

```
$ dotnet build Orders.Worker
  Orders.Worker -> .../bin/Debug/net11.0/osx-arm64/Orders.Worker.dll
  Cloudflare.Workers.Sdk: RuntimeIdentifier=osx-arm64 CloudflarePublish=false _IsPublishing= SelfContained=false
Build succeeded. 0 Warning(s) 0 Error(s)

$ dotnet publish Orders.Worker -c Release
  Cloudflare.Workers.Sdk: RuntimeIdentifier=browser-wasm CloudflarePublish=true _IsPublishing=true SelfContained=true
  Compiling native assets with .../emcc -Oz ... Linking with emcc ... Running wasm-opt ...
  Orders.Worker -> .../bin/Release/net11.0/publish/
```

Restore ran separately per mode (host RID in `obj/Debug/net11.0/osx-arm64`, `browser-wasm` for publish). The relink (`InvariantGlobalization=true`) ran under the wrapper exactly as in S1 (~10 s).

### 4.3 Is `PublishRuntimeIdentifier` ignored when `RuntimeIdentifier` is set? (question 3)

**Yes.** Plain `Microsoft.NET.Sdk` project `spikes/S3/probe-pubrid/Probe.csproj`:

```
$ dotnet publish -p:RuntimeIdentifier=osx-arm64 -p:PublishRuntimeIdentifier=browser-wasm -c Release -getProperty:RuntimeIdentifier -getProperty:PublishRuntimeIdentifier -getProperty:PublishDir
{"RuntimeIdentifier":"osx-arm64","PublishRuntimeIdentifier":"browser-wasm","PublishDir":"bin/Release/net11.0/osx-arm64/publish/"}

$ dotnet publish -p:PublishRuntimeIdentifier=browser-wasm ...      # RuntimeIdentifier empty
{"RuntimeIdentifier":"browser-wasm","PublishRuntimeIdentifier":"browser-wasm","PublishDir":"bin/Release/net11.0/browser-wasm/publish/"}
```

Limit of the test: `RuntimeIdentifier` was passed as a global property; set in a project body the SDK logic is the same (`PublishRuntimeIdentifier` is only consulted when `RuntimeIdentifier` is empty), but that variant was not run separately. Consequence: `PublishRuntimeIdentifier` cannot be the mechanism; DEC-14's "does not rely on it" is right.

### 4.4 Is `_IsPublishing=true` set on each publish path? Is A′ needed? (question 4)

| Path | `_IsPublishing` | Result without A′ | Result with `-p:CloudflarePublish=true` |
|---|---|---|---|
| `dotnet publish` | **true** (seen in the info target) | correct `browser-wasm` output | not needed |
| `dotnet msbuild -restore -t:Publish` | **empty** (info target: `_IsPublishing=`; RID stayed `osx-arm64`) | **silently publishes a host-RID framework-dependent app** (`Orders.Worker`, `web.config`, `wwwroot`; no `_framework`). With the wrapper's guard: `error CFW3001` | correct `browser-wasm` output, serves 200 |

```
$ dotnet msbuild Orders.Worker -restore -t:Publish -p:Configuration=Release -p:PublishDir=.../out/a-msbuild-plain/
  Orders.Worker -> .../bin/Release/net11.0/osx-arm64/Orders.Worker.dll
.../Sdk/Sdk.targets(11,5): error CFW3001: Publishing a Cloudflare Worker needs the browser-wasm runtime identifier. Use 'dotnet publish', or pass -p:CloudflarePublish=true ...
```

(The silent host-RID publish was observed before the guard existed.) **A′ is needed for `dotnet msbuild -t:Publish`**; the VS Publish path is in 03 (FC-1) and was not tested here, but it will behave like `-t:Publish`.

### 4.5 Can a test project reference the Exe, and what breaks? (question 5)

**It works.** `Orders.Tests` (xUnit v3, `net11.0`, `OutputType=Exe`) has `<ProjectReference Include="../Orders.Worker/Orders.Worker.csproj" />`. No NETSDK150x self-contained mismatch (the SDK resets `SelfContained=false` on the host) and no RID conflict (the test project has no RID; the Worker builds for the host RID, which `ProjectReference` accepts).

What the host sees:
- `[JSExport]` methods compile and are ordinary static methods: `Hello.Greet("host")` works in a test.
- `[JSImport]` methods compile, but **throw `PlatformNotSupportedException` when called on the host**, and callers get **`warning CA1416`** (`'Hello.HostUpper(string)' is only supported on: 'browser'`). The test `JSImport_method_throws_on_the_host` documents it; the template must keep logic in pure methods and the bridge behind an interface (DEC-14 already says `IHostBridge`).
- `System.Runtime.InteropServices.JavaScript` exists in the CoreCLR reference set, so no extra reference is needed.

### 4.6 Does `dotnet test` pass from a clean state with no extra steps? (question 6)

**Yes on macOS** after deleting every `bin`/`obj`/`.stage`/`out`/`feed` inside `spikes/S3` (done by `run-all.mjs`; plain `rm`-equivalent of `git clean` for build output):

```
candidate-a: $ dotnet test
Test run summary: Passed!   total: 5  failed: 0  succeeded: 5  skipped: 0
candidate-b: $ dotnet test
Test run summary: Passed!   total: 3  failed: 0  succeeded: 3  skipped: 0
```

(A has 2 extra tests: `[JSExport]` as a plain method, and the `[JSImport]` throw.) Notes:
- xUnit v3 is an MTP project; on .NET 10+ `dotnet test` refuses VSTest mode ("Testing with VSTest target is no longer supported by Microsoft.Testing.Platform on .NET 10 SDK and later"). **`global.json` must contain `"test": { "runner": "Microsoft.Testing.Platform" }`**; this is a template asset. With it, `Microsoft.NET.Test.Sdk` and `xunit.runner.visualstudio` are not needed.
- `dotnet test` at the folder root needs a solution file (`.slnx`) or `--project`; the template ships `Orders.slnx`.
- With an empty NuGet cache (`NUGET_PACKAGES=spikes/S3/.nuget-fresh`) both candidates pass too, so nothing depends on prior state beyond the feed (§4.8).

### 4.7 Does each publish path serve 200 through the S1 stage + host? (question 7)

**Yes, all four.** `scripts/serve-probe.mjs` runs S1's `scripts/stage.mjs` (all patches P1–P8, B1 applied with their match-count assertions, unchanged) then `cf dev` with S1's host shim:

| Output | Publish command | `GET /` |
|---|---|---|
| `a-publish` | `dotnet publish -c Release -o out/a-publish` | 200 |
| `a-msbuild` | `dotnet msbuild -restore -t:Publish -p:CloudflarePublish=true ...` | 200 |
| `b-publish` | same as A, candidate B | 200 |
| `b-msbuild` | same as A′, candidate B | 200 |

```
GET / -> HTTP 200
Hello, workerd, from .NET 11.0.0 (browser-wasm); sum of squares 1..1000 = 333833500
PASS (a-publish, cf)
```

Staged payload (excluding the manifest): A 3,107,384 B, B 3,111,779 B (S1 hello was 3,169,516 B before staging because it also shipped `System.Console`; S3's `Program.cs` avoids it, so only `Orders.Worker.bin`, `System.Private.CoreLib.bin` and `System.Runtime.InteropServices.JavaScript.bin` ship). The `dotnet publish` and `-t:Publish` outputs are byte-identical in size, as expected. Note `cf dev` needed the stage dir's `package.json` to declare `cf` and `wrangler` as devDependencies (it checks `package.json`); `node_modules` is a symlink to S1's (read-only use).

### 4.8 Local feed: how a user gets the SDK

Two ways were considered:
1. **`global.json` `msbuild-sdks` + NuGet feed** (used): `"msbuild-sdks": { "Cloudflare.Workers.Sdk": "0.0.1-spike" }` and a `NuGet.config` with the local folder feed `../feed` plus nuget.org. `<Project Sdk="Cloudflare.Workers.Sdk">` then resolves from the package's `Sdk/` folder. Works; the NuGet SDK resolver caches by version, so **editing the SDK without bumping its version needs the cache folder `~/.nuget/packages/cloudflare.workers.sdk/<version>` deleted and `dotnet build-server shutdown`** (an MSBuild node held stale files once; found the hard way: three confusing builds before a shutdown fixed it).
2. `Sdk="path"` / `MSBuildSDKsPath`: not tried; the NuGet route is what the template will ship (`<Project Sdk="Cloudflare.Workers.Sdk/x.y.z">` also works without `global.json`).

**Fresh clone**: without `feed/` the first build fails: `error : Could not resolve SDK "Cloudflare.Workers.Sdk" ... Unable to find package Cloudflare.Workers.Sdk. No packages exist with this id in source(s): local-cloudflare-sdk, nuget.org` and a warning that the local source does not exist. The spike therefore needs `node scripts/pack-sdk.mjs` once. In the product the package comes from a real feed, so this is a POC-only step.

## 5. VS Code unit-test debugging (needs user observation)

Assets (template content, inside each candidate): `.vscode/launch.json`, `tasks.json`, `extensions.json` (candidate-a and candidate-b identical). The root `/.vscode/` ignore does not match them (`git check-ignore` exits 1).

- `tasks.json` `test-wait-for-debugger`: `dotnet test --project Orders.Tests` with `TESTINGPLATFORM_WAIT_ATTACH_DEBUGGER=1`, a background task that is "ready" when it prints `Waiting for debugger to attach`.
- `launch.json` "Attach to unit tests (pick the Orders.Tests process)": `type: coreclr`, `request: attach`, `processId: ${command:pickProcess}`, `preLaunchTask: test-wait-for-debugger`.

Note on the mechanism: **`VSTEST_HOST_DEBUG=1` does not apply** to xUnit v3 / MTP. The MTP equivalent `TESTINGPLATFORM_WAIT_ATTACH_DEBUGGER=1` works. (Native xUnit v3 also has `-waitForDebugger` and `-debug` when running the test exe directly.) Observed (with `dotnet test --project Orders.Tests --output Detailed --no-ansi`; the output appears when the run ends, the test host was killed after 12 s because no debugger attached):

```
/…/Orders.Tests.dll (net11.0) Zero tests ran
Exit code: 143
  Standard output: Waiting for debugger to attach... Process Id: 75585, Name: Orders.Tests
```

**Not observed (no UI access): the actual attach, breakpoint hit, and Test Explorer behaviour.** Steps for the user (C# extension 2.160.4 is already installed; otherwise `code --install-extension ms-dotnettools.csharp`):
1. `cd spikes/S3/candidate-a` (needs `node ../scripts/pack-sdk.mjs` once from `spikes/S3`), `code .`.
2. Set a breakpoint in `Orders.Worker/OrderHandler.cs` (`Greet`).
3. Run and Debug → "Attach to unit tests (pick the Orders.Tests process)" → F5. The task starts and the test host pauses; in the process picker choose `Orders.Tests`.
4. Expected: the breakpoint hits in `OrderHandler.Greet`; stepping works across the Worker project (a project reference to the Exe). Report whether the picker lists the process, whether the breakpoint binds (source in the referenced Exe), and whether the C# Dev Kit Test Explorer lists/runs/debugs the xUnit v3 (MTP) tests.
5. Repeat in `candidate-b` (breakpoint in `Orders.Core/OrderHandler.cs`).

## 6. Linux / Windows

- **Linux: not run.** Docker runs, but `mcr.microsoft.com/dotnet/sdk:11.0` is not present locally, and the brief allows it only if cheap. Command to run (untested): `docker run --rm -v "$PWD/spikes/S3":/s -w /s mcr.microsoft.com/dotnet/sdk:11.0 sh -c 'dotnet pack sdk/Cloudflare.Workers.Sdk -c Release && cd candidate-a && dotnet test'` (the mounted `bin`/`obj` from macOS must be deleted first). Expected risk: the host RID fallback `RuntimeInformation.RuntimeIdentifier` (Linux musl/glibc naming) and the apphost.
- **Windows: post-POC** (as amended).

## 7. Chosen candidate and why

**Candidate A (single Worker project, wrapper SDK) for the template; B kept as the documented fallback.**

Why A: every exit criterion passed on A; the user gets one project, the test project references it directly, and `dotnet test`/`dotnet build`/`dotnet publish` all behave. A and B publish byte-equivalent output.

Why not unconditional: A depends on SDK internals that changed behaviour under us four times in one spike (§4.1): StaticWebAssets import conditions, forced `SelfContained`, SDK defaults that "when empty" cannot override, and the nested-publish property protocol (`_WasmIsPublishing`, `WasmBuildingForNestedPublish`). Any .NET servicing release could shift one. Mitigations: `run-all.mjs` is the compatibility canary (run on every SDK bump and in CI), the CFW3001 guard turns the silent wrong-RID publish into an error, and B stays a one-line-per-file change away (move handlers to `Core`). B itself still uses the wrapper SDK for the Worker project but no longer needs the host-RID trick for tests (tests never reference the Worker); the host-RID mode then only matters for `dotnet build` of the whole solution.

## 8. DEC-14 final status

**Settled: Candidate A, with A′ for `dotnet msbuild -t:Publish` / non-`dotnet publish` tools, a CFW3001 guard, and Candidate B as the documented fallback.** Specifics to record in DEC-14: the wrapper must not rely on `_IsPublishing` alone (nested publish), must import StaticWebAssets for the host RID, must reset `SelfContained`/`PublishTrimmed`; `PublishRuntimeIdentifier` is confirmed ignored; `global.json` needs the MTP runner for xUnit v3.

## 9. Answers: what the spike shows us (§12.3)

1. **Can a wrapper SDK import the WebAssembly SDK cleanly?** Yes, 0 warnings, but only with the StaticWebAssets import, the property overrides and the nested-publish detection (§4.1).
2. **Pre-set `RuntimeIdentifier`: restore/build on host and still publish `browser-wasm`?** Yes (§4.2).
3. **`PublishRuntimeIdentifier` ignored when `RuntimeIdentifier` set?** Yes (§4.3).
4. **`_IsPublishing` on each path; is A′ needed?** Set by `dotnet publish`; not set by `dotnet msbuild -t:Publish` (A′ needed there; silent wrong output without the guard) (§4.4).
5. **Can a test project reference an Exe that publishes for WASM?** Yes; `[JSImport]` throws `PlatformNotSupportedException` on the host with CA1416 warnings; `[JSExport]` is a plain method (§4.5).
6. **What does the user see in VS Code?** Not observed; the test host pauses and prints its PID (§5).

## 10. Deviations

- **Brief expected the C# extension to be missing**: it is installed (2.160.4, plus C# Dev Kit); the install note is kept in §5.
- **`VSTEST_HOST_DEBUG=1` → `TESTINGPLATFORM_WAIT_ATTACH_DEBUGGER=1`**: xUnit v3 on .NET 10+ SDKs runs on MTP, where VSTest's variable does not apply.
- **Planned "SDK imports WebAssembly props after pre-setting the RID" → actual: plus StaticWebAssets import, overrides, nested-publish detection** (§4.1).
- **Wrapper also carries a CFW3001 publish guard** (not in the brief) because the unguarded `-t:Publish` result is silently wrong.
- **S1 host reused by copying S1's `worker/*.mjs` into a git-ignored stage dir and running S1's `stage.mjs` with that cwd**; nothing in `spikes/S1` or `spikes/shared` was edited. The `cf` binary and Wrangler are used through a symlink to `spikes/S1/node_modules`.
- **The candidates' Worker uses `Hello.Greet`** (global namespace) because S1's `index.mjs` calls `exports.Hello.Greet`.
- **`pack-sdk.mjs` no longer deletes the NuGet cache** (an earlier version did; removed because Safety Net blocks such deletion in shell form, so it must not be hidden in a script). Bump the version instead.
- **No deploy** was done (not needed); no Cloudflare resources were created.

## 11. Open issues

1. **VS Code attach and Test Explorer** not driven (§5).
2. **Linux** not run (§6); **Windows** post-POC.
3. **VS Publish / FC-1** path not tested (belongs to 03); expected to need A′.
4. The wrapper SDK's SDK-internal couplings (§7) need the canary run on each .NET servicing update; not yet in any CI.
5. `Microsoft.DotNet.HotReload.WebAssembly.Browser.dll` and `wwwroot` appear in host build output; harmless, not suppressed.
6. Candidate B's Worker still uses the wrapper (host-RID mode). Whether B with the stock `Microsoft.NET.Sdk.WebAssembly` (no wrapper) is viable was not tried.
7. `Debug` publish through the wrapper (`-c Debug`) was not tested; S1 showed Debug output is scan-unclean anyway.
8. Only `xunit.v3` 4.0.3 / MTP 2.5.2 tried; Rider (Could) not tried.

## 12. Proposed spec changes (for `02-specification.md`; not applied: specs 00–03 are under another change)

1. **DEC-14.** Current: "`Cloudflare.Workers.Sdk` pre-sets `RuntimeIdentifier` to the host RID before importing the WebAssembly props, and sets `browser-wasm` when `_IsPublishing=true`". Proposed: add that the wrapper (a) must also import `Microsoft.NET.Sdk.StaticWebAssets` props/targets when the RID is not `browser-wasm`, (b) must reset `SelfContained=false`/`PublishTrimmed=false` for host builds and set `OutputType`/`AllowUnsafeBlocks` unconditionally, (c) must detect the WebAssembly SDK's nested publish evaluation (`_WasmIsPublishing`, `WasmBuildingForNestedPublish`) because `_IsPublishing` is emptied there. Evidence: §4.1.
2. **DEC-14 status.** "Provisional; S3" → "Settled (Candidate A; A′ for `dotnet msbuild -t:Publish` and any tool that does not set `_IsPublishing`; B documented fallback)". Evidence: §4.4, §7.
3. **DEC-14, `PublishRuntimeIdentifier`.** "recalled (not verified)" → "verified: ignored when `RuntimeIdentifier` is set". Evidence: §4.3.
4. **DEC-14 / new diagnostic.** Add diagnostic **CFW3001** (error): publishing without `browser-wasm` (`_IsPublishing` not set and `CloudflarePublish` not true). Without it `dotnet msbuild -t:Publish` silently emits a host-RID app. Evidence: §4.4. (Check the diagnostic numbering against the CFW registry; 3001 was chosen only for the spike.)
5. **Template assets / US-DX-01.** `global.json` must contain `"test": { "runner": "Microsoft.Testing.Platform" }` (xUnit v3 on .NET 10+/11 SDK), plus `msbuild-sdks` for the SDK version; the test project needs only `xunit.v3` (no `Microsoft.NET.Test.Sdk`, no `xunit.runner.visualstudio`); the template includes a `.slnx`. Evidence: §4.6.
6. **§12.3 / US-DX-02 debugging recipe.** Replace `VSTEST_HOST_DEBUG=1` with `TESTINGPLATFORM_WAIT_ATTACH_DEBUGGER=1` for xUnit v3 (MTP), with the `launch.json`/`tasks.json` of `candidate-a/.vscode`. Evidence: §5.
7. **Testing guidance (§ on `IHostBridge` / DX docs).** `[JSImport]` methods throw `PlatformNotSupportedException` on the host and trigger CA1416; keep handler logic in pure methods and put the bridge behind an interface; `[JSExport]` methods are plain methods. Evidence: §4.5.
8. **§4.1 repo layout.** Add `spikes/S3/` and say the S3 canary `scripts/run-all.mjs` is the SDK-compatibility check to be run on every .NET SDK update (and become a CI job in the product). Evidence: §7.
9. **NuGet SDK caching note for contributors:** after editing the SDK without a version bump, remove `~/.nuget/packages/cloudflare.workers.sdk/<version>` and run `dotnet build-server shutdown`. Evidence: §4.8.

## 13. Inputs for S5 / S8 / S9

- **S5 (`cf`):** `cf dev` found no dev server until `package.json` listed `cf` and `wrangler` in `devDependencies` (it reads `package.json`, not `node_modules`); a symlinked `node_modules` was enough. S3 stage dirs (`spikes/S3/.stage/<name>/`) contain a working minimal `cloudflare.config.ts` (no domains, flags `no_nodejs_compat*`) over a staged .NET Worker.
- **S8:** the wrapper SDK's property set is where heap/GC properties go (`EmccInitialHeapSize` etc. would be conditional on `CloudflarePublish`); the relink (`InvariantGlobalization=true`) works under the wrapper; the nested publish passes through only a fixed property list, so any new publish-only property must not depend on `_IsPublishing`, use `$(CloudflarePublish)`.
- **S9:** hello via the wrapper stages to 3.11 MB raw (no `System.Console`); any S9 variant project should use the wrapper and publish with `scripts/run-all.mjs`-style commands (`dotnet publish -o`), then `serve-probe.mjs`.
- **Everyone:** for side-by-side publishes use `-o` or `PublishDir` per variant; `dotnet publish -o` and `-p:PublishDir=...` both produced a `wwwroot/_framework` root accepted by S1's stager. In host mode the build output is `bin/<cfg>/net11.0/osx-arm64/`; in publish mode `bin/Release/net11.0/publish/` (no RID folder).
- **Changes wanted in `spikes/shared` / `spikes/S1`:** none required. Optional: make S1's `stage.mjs` take the `worker/` directory (and host file locations) as arguments, so other spikes do not need to copy `worker/*.mjs` into a stage dir.
