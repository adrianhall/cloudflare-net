# Engineering Specification — Cloudflare Workers for .NET

| | |
| --- | --- |
| **Status** | Draft v0.11 |
| **Date** | 2026-11-26 |
| **Owners** | Adrian Hall <ahall@cloudflare.com> with AI assistance |
| **Related docs** | [00-project-brief.md](00-project-brief.md) · [01-requirements.md](01-requirements.md) · [03-vs-spec.md](03-vs-spec.md) (post-POC Visual Studio follow-up) · spike evidence: [S1](spike-s1-result.md), [S2](spike-s2-result.md), [S3](spike-s3-result.md), [S5](spike-s5-result.md), [S8](spike-s8-result.md), [S9](spike-s9-result.md), [S10](spike-s10-result.md), [S11](spike-s11-result.md); draft upstream reports (user files them): [S10-workerd-bug.md](S10-workerd-bug.md), [S10-dotnet-runtime-bug.md](S10-dotnet-runtime-bug.md) |

Conventions: **MUST/SHOULD/MAY** follow RFC 2119. Requirement IDs (`US-…`) refer to 01. Facts about external products were verified on 2026-11-25 against the sources in §18; anything marked **(verify)** was not verified and must be checked at implementation time. Size numbers marked **est.** are estimates; S1 measured the BCL ledger and §5.2 sizes, and an **est.** that remains has not been measured.

## Table of contents

1. [Purpose and scope](#1-purpose-and-scope)
2. [Decisions](#2-decisions)
3. [Architecture](#3-architecture)
4. [Repository, packages and versioning](#4-repository-packages-and-versioning)
5. [Size policy and dependency ledger](#5-size-policy-and-dependency-ledger)
6. [Runtime and interop design](#6-runtime-and-interop-design)
7. [API specification](#7-api-specification)
8. [Azure Functions → Cloudflare .NET mapping](#8-azure-functions--cloudflare-net-mapping)
9. [Tooling: SDK, generators, analyzers, templates, VS Code assets](#9-tooling-sdk-generators-analyzers-templates-vs-code-assets)
10. [Build, publish and deploy with `cf`](#10-build-publish-and-deploy-with-cf)
11. [Security, observability, telemetry, accessibility](#11-security-observability-telemetry-accessibility)
12. [Spikes](#12-spikes) (and 12A [Technical risk register](#12a-technical-risk-register))
13. [Documentation plan](#13-documentation-plan)
14. [Testing plan](#14-testing-plan)
15. [Project CI/CD and release](#15-project-cicd-and-release)
16. [Traceability](#16-traceability)
17. [Open questions](#17-open-questions) (resolved and still open)
18. [References](#18-references)
19. [Changes in v0.6 to v0.11](#19-changes-in-v06-to-v11)
20. [Implementation plan (DEC-80)](#20-implementation-plan-dec-80)

---

## 1. Purpose and scope

This document specifies how to build "Cloudflare Workers for .NET": a build SDK, runtime library, generators/analyzers, templates (for VS Code and the `dotnet new` CLI), a test kit, samples and documentation that let C# developers target Cloudflare Workers, Durable Objects and Workflows from **.NET 11**, compiled to WebAssembly.

This is a **proof of concept (POC)** (DEC-40): packages go to a local folder NuGet feed, the developer experience is **VS Code + the `dotnet new` CLI on macOS** (DEC-55), and the licence is MIT with no CLA. **All Visual Studio / VSIX work is post-POC and lives in [03-vs-spec.md](03-vs-spec.md)** (DEC-54). GA-only work (Marketplace publishing, prefix reservation, public-feed package signing, support policy, 1.0 lock) is kept in this document but labelled **post-POC**. In scope: the brief's deliverables D1–D5 and D7–D10 (D6, the VSIX, is in 03). Out of scope: items in the brief's non-goals and the Won't stories in 01.

The reference application used throughout is **Orders**:

- `Env` binds D1 `app-db`, KV `cache`, Queue `jobs`, a `Counter` Durable Object namespace, an `OrderWorkflow` binding, secret `PAYMENTS_API_KEY`, var `API_ORIGIN`.
- `GET/POST /orders` use D1; `POST /orders/{id}/pay` creates an `OrderWorkflow`; `GET /counters/{name}` calls the `Counter` DO.

## 2. Decisions

Records of choices made in this spec. "Deviation" marks a refinement of the brief's design direction.

| ID | Decision | Rationale | Status |
| ---- | ---------- | ----------- | -------- |
| **DEC-01** | v1 targets **Mono `browser-wasm`** with `UseMonoRuntime=true` set explicitly; CoreCLR-WASM is a deferred investigation for .NET 12 (ID S6 reserved, §12.8). | .NET 11 Blazor WASM remains on Mono; CoreCLR-WASM stability is targeted at .NET 12. | Settled |
| **DEC-02** | Single-threaded only; `WasmEnableThreads=false`. | Threaded builds reject the shell environment Workers present. | Settled |
| **DEC-03** | A **custom Workers host shim** imports `dotnet.native.wasm` as a bundled `WebAssembly.Module` (Wrangler's default CompiledWasm rule) and hands it to the **stock loader** as the `dotnetwasm` asset (`buffer`); the loader's compile step is **patched** (P1, P2; DEC-64) to require an already-compiled `WebAssembly.Module`, and the runtime's own instantiate path then calls `WebAssembly.instantiate(module, imports)`. Nothing is ever compiled from bytes. A user-supplied Emscripten `instantiateWasm` is **not** used. *S1: [spike-s1-result.md](spike-s1-result.md) §3, §4, §7, §9 (1).* | Loader's `streamingCompileWasm`/`new WebAssembly.Module(bytes)`/`WebAssembly.compile` use runtime compilation, forbidden by Workers. | Settled; confirmed by S1 (text changed) |
| **DEC-04** | Jiterpreter disabled (`BlazorWebAssemblyJiterpreter=false` and runtime option `--no-jiterpreter-traces-enabled`). | Generates WebAssembly at runtime. *S1: confirmed ([spike-s1-result.md](spike-s1-result.md) §7): jiterpreter off via the `--no-jiterpreter-*` runtime options; its three `new WebAssembly.Module` sites are patched to throw (P4).* | Settled |
| **DEC-05** | AOT (`RunAOTCompilation`) is **off by default**, opt-in via `CloudflareAot` (DEC-66). | S2: no benefit for hello-class Workers; +4–6 MiB upload ([spike-s2-result.md](spike-s2-result.md) §14). | Settled |
| **DEC-06** | **Bundler delegation:** SDK emits a Worker folder; `cf` delegates bundling to Wrangler (listed in `package.json`). What `cf` hands over is **Build Output v1** (`.cloudflare/output/v1/config.json` plus `workers/default/worker.config.json` and `bundle/`), **not** a `wrangler.config.ts` (S5). No direct Build Output emission by the SDK in v1. | Build Output format not public (US-SDK-10 Won't). | Settled; verify at `cf` GA |
| **DEC-07** | **User-owned `cloudflare.config.ts`** imports and spreads a generated fragment `cloudflare.dotnet.ts` (project root, **committed**, regenerated deterministically on every build; a stale committed copy fails the CI build check `CFW2009`; the template ships an initial generated copy so `cf` commands work on a fresh clone; not inside the cf-owned `.cloudflare/` folder). Generator never edits user files. The fragment exports functions of the worker name (DEC-78) and is written by the Node packaging tool (DEC-76). | Keeps user control; avoids clashes with cf-owned output. *S5: the relative `.ts` import resolves under `cf build`, `cf dev`, `cf deploy` and `cf workers versions create` ([spike-s5-result.md](spike-s5-result.md) §4).* | Settled |
| **DEC-08** | **Separate DO and Workflow JS classes** are generated per `[DurableObject]`/`[Workflow]` type, forwarding to a single .NET dispatcher through the host. | Cloudflare requires exported JS classes. | Settled |
| **DEC-09** | **No runtime DI container.** `Program.cs` builder is analysed; the generator emits direct construction code. | Size; no reflection/expression trees. | Settled |
| **DEC-10** | **Own HTTP types** (`WorkerRequest`/`WorkerResponse`), not ASP.NET Core or `HttpRequestMessage`. *Amended by DEC-58.* | Re-justified on its own merits: size (no `System.Net.Http`, no ASP.NET Core), and the shape mirrors the Workers `Request`/`Response` model (method, URL, headers, buffered body, status) so the interop frame (§6.3) stays tiny. Formerly also cited Azure familiarity, which is no longer a reason. | Settled; amended |
| **DEC-11** | **JSON paths (S9).** (a) **User payloads** (`WorkerRequest.ReadFromJsonAsync<T>`, DO RPC, queue messages, KV values) use **System.Text.Json source generation** only: **the user declares a partial `JsonSerializerContext` with `[JsonSerializable]`**, and our generator emits parameterless `ReadFromJsonAsync<T>()` / `WriteAsJson<T>()` extensions over it (`Cloudflare.Workers.Generated.WorkerJsonExtensions`, which look the type info up through the context's `IJsonTypeInfoResolver`). **There is no generated `WorkersJsonContext`:** the STJ source generator cannot see another generator's output (P2, IMP-22). `CFW0006` when a used type is not in a context. Reflection-free, trim-clean. (b) **Internal frames and small JSON** use `Utf8JsonReader`/`Utf8JsonWriter` directly (no hand-rolled parser to own). (c) **Large results** (D1 results beyond ~32 rows / 8 KB, Workflow step outputs up to 1 MiB) are parsed in JS and cross as typed columns (DEC-13). (d) A **custom reader/writer is post-POC**: +35 KB raw / +14 KB gzip against +192 / +70 KB for (b), and 1.3–1.8× cheaper than (b); adopted only after a conformance suite, fuzzing, strict number validation and a depth limit exist. Measured ([spike-s9-result.md](spike-s9-result.md) §5, §8): **CPU, not memory, is the binding constraint**. The Mono interpreter deserialises 1 MiB at ≈ 2.6 MB/s (STJ), 3.3 (b), 4.8 (d); platform CPU for a 1 MiB step output: STJ 411 ms deserialise / 227 ms serialise, (b) 317 / 270, (d) 220 / 167, **JS parse + typed handoff 27 / 15 ms**; 100 D1 rows deserialise in 7.4 ms (STJ), 5.9 (b), 3.7 (d), **0.43 (JS)**. One 1 MiB operation allocates 1.7–3.3 MB (14–20 MB peak managed heap over a 4 MB base). AOT (DEC-66) makes STJ 6–19× faster. | Correctness and ecosystem for user types; the JS route is 8–17× cheaper for large payloads. | Settled (POC) |
| **DEC-12** | **Own minimal logging** (`ILogger`-shaped, in `Cloudflare.Workers.Logging`) in the core, plus a **Microsoft.Extensions.Logging adapter package offered in the POC** (DEC-45). | Core stays small; ecosystem interop available on demand. | Settled |
| **DEC-13** | **Interop = batched, framed byte/UTF-8 messages**, one JS↔.NET crossing per operation; no per-field `JSObject` traffic. **Refinement (S9):** results that are large or numerous cross as **one call of typed columnar arrays** (`int[]`, `double[]`, `string[]` plus meta scalars) after `JSON.parse` in the host, not as JSON bytes that .NET parses; threshold 8 KB or 32 rows; the array-row JSON frame (12.2 KB against 18.4 KB for 100 rows) is the fallback frame. `JSON.parse` yields doubles, so `int`/`long` extraction needs explicit checks (DEC-27); when only bytes exist the host decodes first (`TextDecoder`, 2.1 ms per MiB deployed). | ~10× per-call overhead; GC handle cost; S9 CPU data. | Settled |
| **DEC-14** | **Project shape: Candidate A is Settled; B is the documented fallback.** A single Worker `Exe` project on `Cloudflare.Workers.Sdk`, referenced directly by an xUnit v3 test project. `Microsoft.NET.Sdk.WebAssembly` sets `RuntimeIdentifier=browser-wasm` when it is empty, so the wrapper SDK does not merely pre-set the RID: it (a) pre-sets `RuntimeIdentifier` to the host RID for ordinary builds and sets `browser-wasm` itself when publishing, (b) imports the `Microsoft.NET.Sdk.StaticWebAssets` props and targets when the RID is not `browser-wasm`, (c) resets `SelfContained=false` and `PublishTrimmed=false` for host builds and sets `OutputType` and `AllowUnsafeBlocks` unconditionally, (d) detects the WebAssembly SDK's nested publish evaluation (`_WasmIsPublishing`, `WasmBuildingForNestedPublish`; `_IsPublishing` is emptied there), and (e) decides once in `Sdk.props`. **`_IsPublishing=true` is set by `dotnet publish` but not by `dotnet msbuild -t:Publish`**, where an unguarded project silently publishes a host-RID app. **Fallback A′, `-p:CloudflarePublish=true`, is required for `dotnet msbuild -t:Publish`** and for any tool that does not set `_IsPublishing`. Guards: **CFW3001** (publishing without `browser-wasm`), **CFW3002** (publishing with another RID, for example `-r osx-arm64` or a RID in the project body), **CFW3003** (`RuntimeIdentifier=browser-wasm` outside a publish). **`PublishRuntimeIdentifier`:** it is ignored only when `RuntimeIdentifier` is a *global* property (`-p:` or `-r`); with the RID in the project body, `dotnet publish` lets `PublishRuntimeIdentifier` win. It is not honoured by `-t:Publish` and arrives too late for props-time imports, so it is not the mechanism. **`dotnet build` followed by `dotnet publish --no-build`, and `--no-restore` across modes, are unsupported** (`NETSDK1047`: the single `project.assets.json` is per RID); use plain `dotnet publish`. Template assets: `global.json` with `"test": { "runner": "Microsoft.Testing.Platform" }` (xUnit v3 on .NET 10+) and `msbuild-sdks`, and a `.slnx`; the test project needs only `xunit.v3`. `[JSImport]` methods throw `PlatformNotSupportedException` on the host (CA1416): keep logic in pure methods behind `IHostBridge`; `[JSExport]` methods are plain methods. The wrapper couples to SDK internals (four behaviour changes seen in one spike), so S3's `scripts/run-all.mjs` is the **SDK-compatibility canary**, run on every .NET SDK update and in CI. Contributor note: after editing the SDK without a version bump, remove `~/.nuget/packages/cloudflare.workers.sdk/<version>` and run `dotnet build-server shutdown`. *S3: [spike-s3-result.md](spike-s3-result.md) §4, §7, §8, §12. `dotnet test` passed on macOS and Linux (Ubuntu aarch64); the Linux publish was not run (TLS-intercepting proxy). The Visual Studio Publish profile path is in 03 (FC-1) and is expected to behave like `-t:Publish`.* | Keeps desktop tests simple; one project. | Settled |
| **DEC-15** | **Startup: Lazy is the only mode in the POC.** The runtime is initialised on the first request that needs it (loader `create()`), held as a memoised promise in module scope and reused for the life of that isolate. **Eager is rejected** (runtime init needs `setTimeout(0)`, which workerd forbids in global scope; a promise created by a request that has **ended** can never settle, S1) and `CloudflareStartup` does not exist. **Partial-eager is closed (S2):** `WebAssembly.instantiate` of `dotnet.native.wasm` is **< 2 % of init** (0–1 ms of 46–62 ms locally); the cost is .NET runtime initialisation, which needs `setTimeout` and cannot move to global scope; no loader patch was built. Even a working Eager would move at most ≈ 45–55 ms (hello) or ≈ 140 ms (Orders, interpreter) of CPU out of the first request. DO and Workflow classes await readiness inside their first event: `blockConcurrencyWhile` wraps **only** the JS-side `ensureRuntime` (never a managed call), and `OnInitAsync` runs as a once-per-object ready promise (DEC-74). Because isolates are not long-lived (DEC-41), cold start is a **permanent design constraint** (DEC-43). *S10: a promise created by another **live** request does not cancel its waiters and is settled correctly from another live request's context (112/112 waiters deployed), so **concurrent first requests share the one init promise**; aborting the first request during init was tested (local: Worker and DO pass; deployed DO 3/3; deployed stateless 6/6 but isolate coldness was not proven); why workerd distinguishes a foreign promise from one created in the waiter's own context is not established ([spike-s10-result.md](spike-s10-result.md) §4.2, §7). S1: [spike-s1-result.md](spike-s1-result.md) §4c, §7, §10 (6); S2: [spike-s2-result.md](spike-s2-result.md) §15, §18.* | workerd forbids async I/O, timers and random-value generation in global scope, and runtime init is promise-based. | Settled |
| **DEC-16** | **Paid plan is the baseline; the Free plan is not viable.** Measured cold CPU (S2, platform-reported): hello 44 ms p50 / 90 p95 (minimum 34–38 ms), Orders 143 / 296 (AOT 61 / 117), DO activation 112 / 188, chain 169 / 333. **Every cold request measured exceeds the Free plan's 10 ms CPU limit, from 3.4× (hello minimum) to ≈ 59× (589 ms, the slowest Orders cold request, in IAD).** Cold requests are not rare (21–52 % of requests after a deploy, 8 % of the first 100 after idling). Limits ([workers/platform/limits](https://developers.cloudflare.com/workers/platform/limits/), fetched 2026-11-25): Free CPU 10 ms per HTTP request; Paid default 30 s (up to 5 min); memory 128 MB; Worker size 64 MiB uncompressed on both plans (no compressed limit); startup 1 s. The documented Free consequence is error 1102; **that outcome is inferred from the limits page, not tested.** On Paid the 30 s default (budget 15 s, DEC-37) leaves ≥ 25× margin over the worst cold request measured at the time. *S2: [spike-s2-result.md](spike-s2-result.md) §17.* | Cold CPU and its frequency. | Settled |
| **DEC-17** | **Webcil off; non-Webcil assemblies ship as `.bin` files imported as `Data` (ArrayBuffer)**, per DEC-29. `WasmEnableWebcil=false`. *S1: Webcil gave identical size, deploy time and Startup Time within noise and needs a JS unwrap step per assembly ([spike-s1-result.md](spike-s1-result.md) §4e). The many-wrappers deploy-validation concern was not covered (4 assemblies).* | Equal cost, extra code path. | Settled |
| **DEC-18** | **Test-time SQLite** (`Microsoft.Data.Sqlite`) is allowed in `Cloudflare.Workers.Testing` only. | Never in bundle. | Settled |
| **DEC-19** | **Test framework:** xUnit v3 on Microsoft.Testing.Platform for the project and for the templates' default test project. MSTest offered by template parameter (`--test-framework`). | Modern, MTP-native, strong parallelism; matches `dotnet test` in .NET 11 SDK. | Settled |
| **DEC-20** | **Docs toolchain:** DocFX for API reference and conceptual docs (Markdown), published as a static site (on Cloudflare Pages/Workers Static Assets). | Reads XML docs and Markdown, supports .NET `xref`, snippet includes with regions, familiar Microsoft-style layout. | Settled |
| **DEC-21** | **Workflow step names are compile-time constants** (analyzer error `CFW0005`); dynamic steps use `StepName.For("charge", index)` (constant base + deterministic primitive value, exempt from `CFW0005`; see §9.4). | Platform memoises by name. | Settled |
| **DEC-22** | **Cron 5-field only.** 6-field NCRONTAB is rejected by analyzer with a fix. | Cloudflare cron syntax. | Settled |
| **DEC-23** | **Migrations are not part of the bundle**; applied with `cf d1 migrations apply`. | Size, tooling alignment. | Settled |
| **DEC-24** | **`wrangler.jsonc` generation** is Could; default is `cloudflare.config.ts` only. | `cf` does not read `wrangler.jsonc`. | Settled |
| **DEC-25** | **Deviation from brief:** no separate `Cloudflare.Workers.Abstractions` package; `Cloudflare.Workers` carries the public contracts and `IHostBridge`. | Fewer packages. | Settled |
| **DEC-26** | **Deviation from brief:** `Cloudflare.Workers` references the Generators and Analyzers packages so a single `PackageReference` (implicit via SDK) delivers everything; both are also publishable independently for libraries. | One reference. | Settled |
| **DEC-27** | **Interop of 64-bit integers:** D1 numbers pass through JavaScript doubles; the mapper **throws** on integers beyond ±2^53 rather than truncate; large IDs should be `TEXT` or selected with `CAST(x AS TEXT)`. | Platform behaviour (verified in D1 docs). | Settled |
| **DEC-28** | **Callbacks across the boundary use integer callback IDs** and a JSExport entry (`RunCallback`), not marshalled delegates. | Fewer GC handles; trim-safe; explicit lifetimes. | Settled |
| **DEC-29** | **Assembly import mode:** the packaging task renames managed assemblies to `.bin` so Wrangler's default `Data` module rule gives `ArrayBuffer` ([bundling](https://developers.cloudflare.com/workers/wrangler/bundling/)); `.wasm` files (native module) use the default `CompiledWasm` rule; ICU `.dat` files (only when `InvariantGlobalization=false`) also ship as `.bin`. Module rules are **not** exposed by the `cf` builder API and **none are needed**: `cf` hands Wrangler no `wrangler.config.ts` (Build Output v1, DEC-06); a user-written `wrangler.config.ts` is honoured (camelCase keys via `defineWranglerConfig`). *S1: under `cf dev` and `cf deploy` with no `wrangler.jsonc` and no module rules the defaults applied unchanged ([spike-s1-result.md](spike-s1-result.md) §4e, §6). **S5 confirmed** that the defaults apply unchanged to 7–407 modules and to the nested `managed/` and `managed/bcl/` layout ([spike-s5-result.md](spike-s5-result.md) §9). Cost: ≈ +0.1 ms startup per module, ≈ +0.5 s deploy per 10 modules at BCL sizes (+50 extra modules ≈ +1.5 s / +8 ms; 400 extra ≈ +26 s / +57 ms); no limit error up to 407 modules and 20 MiB gzip.* | Avoids reliance on `cf` module-rule configuration. | Settled |
| **DEC-30** | **Binding naming rule (all binding attributes):** the *env binding name* defaults to the C# property name converted to UPPER_SNAKE (`Db`→`DB`, `Cache`→`CACHE`, `Counters`→`COUNTERS`) and may be overridden with a named `Name = "…"` argument. The positional argument, where present, is the *resource name* (D1 database name, KV namespace title, R2 bucket, queue name, service name). DO and Workflow bindings take the resource from the class. `[Var]`/`[Secret]` have no resource name; their optional positional/`Name` argument is the env name. | One rule, no ambiguity. | Settled |
| **DEC-31** | **`cf` mode rule:** with Wrangler-delegated builds a build records a mode only when `cf build --mode` is passed; with no recorded mode `cf deploy --prebuilt` must not pass `--mode`. CI uses `cf build --mode production` then `cf deploy --prebuilt --mode production`. ([cf projects](https://developers.cloudflare.com/cf/projects/#deploy-a-prebuilt-build)) | Documented `cf` behaviour. | Settled; re-verify at GA |
| **DEC-32** | **Explicit D1 provisioning for templates and CI:** create the database once (`cf d1 create --name <NAME>`; `cf d1 list` shows names and IDs; resource commands take IDs, not names), record its ID in `cloudflare.config.ts` (ID set ⇒ no auto-provision), run migrations before every deploy. Auto-provision stays documented as the quick-start alternative. | Deterministic CI ordering. | Settled |
| **DEC-33** | **Status codes** use `System.Net.HttpStatusCode` (`System.Net.Primitives`) rather than a custom enum. *Amended by DEC-58.* *S1: measured **+8.3 KiB raw / +3.3 KiB gzip** (`System.Net.Primitives` 7,680 B), 0.5 % of the 30 KiB re-decision threshold ([spike-s1-result.md](spike-s1-result.md) §4f).* | Re-justified: it is the standard .NET HTTP status enum, so users and libraries already know it and we avoid maintaining a custom enum; the measured cost is tiny. | Settled |
| **DEC-34** | **Gating metrics:** hard startup gates use `startup_time_ms`. **Exact source (S5):** `cf workers versions get <id or latest> --worker <name>` (JSON field `startup_time_ms`), or the `Worker Startup Time: N ms` line printed by `cf deploy` and `cf workers versions create`. `cf workers check` does **not** report it; it is local, for profiling and regression trends only (warning level). | Per cf docs and S5 ([spike-s5-result.md](spike-s5-result.md) §8). *S1 methodology ([spike-s1-result.md](spike-s1-result.md) §4c, §10 (5)): deployed `performance.now()` and `Date.now()` do not advance during CPU work and read 0 at module scope, so in-Worker clocks are never used for startup or cold-start measurement; use platform-reported CPU/wall (Workers Logs telemetry query API: `$workers.cpuTimeMs`, `wallTimeMs`), the version-reported Startup Time and external wall time. S2 detail: events appear 10–40 s late, DO invocations are separate events, check `scriptVersion`, use a fresh DO name per run.* | Settled |
| **DEC-35** | **Money in D1:** samples use integer cents (`long AmountCents`); `decimal` is not a D1 type and is mapped only with diagnostic `CFW0017`. | Idiomatic for SQLite/D1. | Settled |
| **DEC-36** | **Outbound HTTP and DO stubs:** `IFetch`/`Fetch` with `FetchAsync(url, FetchOptions)`; injectable and fakeable. `DurableObjectNamespace<T>` has `IdFromName`, `IdFromString` and `NewUniqueId` (returning `DurableObjectId`) and `Get(id)` and `GetByName(name)` (returning `DurableObjectStub<T>`). The generator emits **extension methods on `DurableObjectStub<Counter>`**, one per exposed RPC method (e.g. `public static ValueTask<long> IncrementAsync(this DurableObjectStub<Counter> stub, long by = 1)`); there is **no generated `CounterStub` type**. Instance members of the stub (`Id`, `FetchAsync`) are reserved RPC names (`CFW0011`). | Instance methods win over extension methods, so typed access must come from extensions on the generic stub. | Settled |
| **DEC-37** | **Budgets are 50 % of the documented platform limits (user decision, v0.11; §5.2):** startup `startup_time_ms` **500 ms** (limit 1 s; one gate for JIT and AOT), **CPU per invocation 15 s** for every cold-request budget (limit 30 s Paid default), `blockConcurrencyWhile` callback **15 s** (limit 30 s), uncompressed upload **32 MiB** (limit 64 MiB), memory per isolate **64 MB** (limit 128 MB), cron / queue consumer / DO alarm wall **7.5 min** (limit 15 min); **HTTP and DO RPC/HTTP have no wall budget** (wall is measured and reported, not gated). Measured by PT-COLD, PT-COLD-DO, PT-COLD-CHAIN (CPU) and PT-START from the Workers Logs invocation log. Under Lazy, `startup_time_ms` measures only module parse + global scope (JS shim, WebAssembly compile/instantiate), **not** .NET init. **S2 reference (not a gate):** the earlier S2-derived budgets (slowest-region p95 × 1.5: hello 520 / 600, Orders JIT 735 / 915, AOT 665 / 835, DO activation 310 / 760, chain 510 / 960, startup 60 / 120 and 110 / 200) stay in §5.2 as reference data. | The documented limits are the contract; S2 measured how far below them a cold start sits. *Sources: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [blockConcurrencyWhile](https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile) (read 2026-11-27); [spike-s2-result.md](spike-s2-result.md) §16.* | Settled |
| **DEC-38** | **Committed generated config:** `cloudflare.dotnet.ts` is committed (reverses the earlier git-ignore). Build property `CloudflareVerifyGeneratedConfig` (default off locally; on when `ContinuousIntegrationBuild=true` **or** the `CI` environment variable is `true`; the template's CI samples also pass `-p:ContinuousIntegrationBuild=true`) regenerates into `obj/` and fails with `CFW2009` if the committed file differs. | Fresh clone must load `cloudflare.config.ts` before any build. | Settled |
| **DEC-39** | **Quick start CI split:** the Quick start runs on every PR locally in workerd (macOS, the POC machine; Linux where cheap) (`WT-QUICKSTART`: new from template, publish, `cf dev`, curl; no deploy). The deploy leg (`ET-QUICKSTART`) runs on label, nightly and at release; The POC is verified on **macOS** (the development machine) with Linux legs where cheap; **Windows legs are post-POC** (labelled, not deleted). | Avoids deploying from untrusted PRs; matches DEC-55. | Settled |
| **DEC-40** | **POC scope (OQ-1/OQ-2):** local work only; packages in a local folder NuGet feed (`artifacts/packages`, referenced by `nuget.config`); developer experience is VS Code + `dotnet new` on macOS (DEC-55; VS/VSIX post-POC, DEC-54); **MIT licence, no CLA**; the `Cloudflare.Workers.*` prefix is *not* reserved now (a Cloudflare identity will own it later). Marketplace publishing, prefix reservation, package signing for public feeds, support policy and the 1.0 lock are **post-POC** (kept in this spec, labelled). | Reduces scope to what proves the idea. | Settled |
| **DEC-41** | **Isolate assumption (OQ-4):** plan on multiple DO instances **not** sharing an isolate, but **do not rely on it**. Measured: S2 observed **2 of 90 .NET DO activations sharing an isolate** (both run 10 of a batch); S8 saw 12 of 12 instances in separate isolates; the rate is not established. **Per-instance state must therefore not live in C# statics.** Locally (`cf dev`) the Worker and every DO instance share one isolate, one .NET runtime and one linear memory, so local runs under-report isolation. Isolates are not necessarily long-lived ([how Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/)); connection reuse does not pin one. Measured churn (S2): 21–52 % of the next nine sequential requests after a deploy land on a new isolate, 4–6 % for a long-lived Worker, 8 % of the first 100 requests after idling and then 0. Consequences: every DO activation runs its own .NET runtime and pays a cold start, and about **240 ms of DO activation wall time is platform overhead independent of .NET** (one batch of 12); a Worker → DO chain can pay **two** cold starts. Budgets: CPU **15 s** per invocation (50 % of the documented 30 s) for the DO activation and the Worker → DO chain; wall is reported, not gated (§5.2, DEC-37); S2 reference, not gates: 310 / 760 ms and 510 / 960 ms. DO wall is the Worker invocation's wall time plus the DO invocation's own CPU. *S10 addendum: **concurrent requests to a stateless Worker do share isolates** (up to 14 of a 16-request burst on one; one isolate served ≈ 2,000 requests), so per-isolate concurrency is a correctness concern (DEC-69). DO activations were one isolate each in every S10 run, but S2 saw 2 of 90 share one, which is why the DEC-69 lock covers DO classes too ([spike-s10-result.md](spike-s10-result.md) §7, §9).* *S1 note: a 5,000-request run saw 5 distinct isolate ids at 6 sample points, which shows fan-out, not reuse rates. S2: [spike-s2-result.md](spike-s2-result.md) §4.6, §16; S8: [spike-s8-result.md](spike-s8-result.md) §7.* | Platform direction and measured sharing. | Settled (budgets); sharing rate open |
| **DEC-42** | **Streaming bodies are deferred** (US-HTTP-09 stays Could, post-POC). The user sees them as valuable later for WebSocket support. | Scope. | Settled |
| **DEC-43** | **No memory snapshots from Cloudflare** for now: US-RT-07 moves to Won't (this release); snapshot-based mitigations are removed (if this changes, revisit). Startup cost is a **permanent design constraint**, which is why the **Paid plan is the baseline** (DEC-16) and the budgets in §5.2 are cold budgets. | OQ-8; S2 measured the cold cost. | Settled |
| **DEC-44** | *Moved to [03-vs-spec.md](03-vs-spec.md) §4.1 (ID kept):* VS 2026 only; VS 2022 dropped; side-loaded `.vsix`, no Marketplace publisher. | OQ-10. | Settled; post-POC |
| **DEC-45** | **MEL adapter in the POC:** package `Cloudflare.Workers.Logging.Extensions` (US-ENV-12, Should) with an `ILoggerProvider` modelled on MEL's `ConsoleLogger`: a JSON formatter shaped like `JsonConsoleFormatter` for Workers Logs and a simple formatter for local dev. Implemented over `Microsoft.Extensions.Logging.Abstractions` only (whose transitive `DependencyInjection.Abstractions` is accepted inside the adapter only, DEC-51); it does **not** reference `Microsoft.Extensions.Logging.Console`, which pulls in Options, Configuration and the DI container. | OQ-12; ecosystem interop without the size of the Console provider. | Settled |
| **DEC-46** | **Node compat off:** for compat dates ≥ 2026-08-04 `nodejs_compat`/`nodejs_compat_v2` are on by default, so `process.versions.node` is defined and the .NET loader takes its `ENVIRONMENT_IS_NODE` code paths ([compat flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)). The template sets a compat date ≥ 2026-11-17 and `compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"]`, which keeps the loader on the shell path. Fallback (proven): the host masks `process` during runtime init. Build check `CFW2010` warns if the user's config re-enables Node compat. *S1 correction ([spike-s1-result.md](spike-s1-result.md) §4b, §10 (10)): with Node compat on the loader **does** take the Node paths and **still initialises** (size delta ≈ 0); what fails is combining Node compat with the P5/P6 import-throwing patches (`process.exit(1)`). P5/P6 are needed only because Wrangler's bundler resolves the literal Node-only `import()`s when Node compat is off.* | Keeps the loader on the supported shell path. | Settled; proven in S1 |
| **DEC-47** | **DO lifecycle mapping:** the generator maps a C# DO class rename or deletion to `exports.durableObject({ storage: "sqlite", state: "created" \| "renamed" \| "deleted", renamedTo? })` ([cloudflare-config](https://developers.cloudflare.com/cf/projects/cloudflare-config/)) via `[DurableObject(RenamedFrom = "Old")]` and an assembly-level `[assembly: DeletedDurableObject("Old")]`. Requirement US-DO-13; tests GT-CONFIG and ET-DO-LIFECYCLE. **Observed (S5, cf 1.0.0-rc.5):** `cf deploy` prints `Durable Object exports reconciliation: Created`, `Renamed: A → B` or `Deleted`; data survives a rename; re-deploying the same renamed config is accepted and prints an `Info: [stale_tombstone] … Safe to remove from exports: <old class>` block, so the generator may drop a `renamed` tombstone after one successful deploy and **surfaces that info block**; dropping the old tombstone in the delete deploy is accepted. **Generator rule:** the generated entry module exports **only classes and handlers**. `bindings.durableObject` requires `worker` in cf 1.0.0-rc.5. | Renaming a class without a lifecycle entry loses data. *[spike-s5-result.md](spike-s5-result.md) §7.* | Settled |
| **DEC-48** | **Relink and heap policy (S8).** **`InvariantGlobalization=true` (the size-optimal default) forces a native relink** (`WasmBuildNative`), so the **`wasm-tools` workload is a documented template prerequisite**, checked by the SDK (missing workload → `CFW2003`). The prebuilt runtime is usable only with ICU (`InvariantGlobalization=false`, `WasmBuildNative=false`): **+2.3 MB raw / +0.88 MB gzip**; `HybridGlobalization` had no effect on size in 11.0.0. S2 saw ≈ +35 ms cold CPU p50 with ICU, but that comparison is **confounded** (prebuilt versus relinked runtime, S2 §15), so it is **not** a reason; invariant stays the default on size (+2.3 MB raw for ICU) and on the S1/S2 evidence. **Heap defaults: DEC-67.** `EmccInitialHeapSize` and `EmccMaximumHeapSize` are emcc link-time flags; without the relink the SDK **fails the build** (`WasmBuildNative is required because EmccInitialHeapSize=…`), never silently ignores them. **`MONO_GC_PARAMS` applies on wasm** and stays the primary control; **S11: the prebuilt (ICU, no-relink) glue passes the shape-tolerant A5/A6 and A7–A9 on 11.0.0, so no amendment is needed here, *provided the DEC-69 host behaviour on prebuilt glue holds: that was not run*; if it needs the relinked glue, the prebuilt/ICU path becomes unsupported;** `nursery-size` is the only useful key. *S1: [spike-s1-result.md](spike-s1-result.md) §4g, §7, §10 (3); S8: [spike-s8-result.md](spike-s8-result.md) §1, §9.* | `WasmApp.Common.targets`: WasmBuildNative is required because InvariantGlobalization=true; ICU costs more than the relink. | Settled |
| **DEC-49** | **Cancellation:** map incoming `request.signal` (fires on client disconnect for compat dates ≥ 2026-11-17, flag `enable_request_signal`) to **`WorkerContext.CancellationToken`**, the single request-scoped token handlers use (for non-HTTP triggers it is cancelled when the invocation ends). `WorkerRequest` has **no** `RequestAborted` member (removed in v0.6 to avoid two tokens). Template compat date ≥ 2026-11-17 (DEC-46). **`request.signal` is not delivered under `cf dev`** (P2 WT-HTTP, IMP-50): a client that aborts during an async handler does not interrupt it, and a request queued for the call lock and then abandoned still runs; it also never fired in S10 §15 deployed **(verify deployed)**. **The token is guaranteed only at invocation end** (it fires exactly once, when the invocation ends). *Amended by DEC-58.* | Platform behaviour; one obvious token. | Settled; amended; signal firing **(verify)** |
| **DEC-50** | **Release-flavour runtime for deploys.** *Premise corrected by S1 ([spike-s1-result.md](spike-s1-result.md) §4d):* in the 11.0.0 pack Release `dotnet.native.js` has **no** `eval`/`new Function`; `dotnet.runtime.js` has a single `new Function` (the debugger proxy, dead in Release) and three jiterpreter `new WebAssembly.Module` sites; there is **no Debug-gated interop `new Function` and no `cspPolicy`**; Debug and Release `dotnet.runtime.js` are byte-identical. Deploys stay on Release because the dead debugger-proxy and jiterpreter sites must be patched (P3/P4) for a clean `cfw-scan`, not because of interop codegen. **No `DYNAMIC_EXECUTION` relink is needed.** | S1 inspection of the real artifacts. | Settled |
| **DEC-51** | **Adapter-only allow-list exception:** `Microsoft.Extensions.DependencyInjection.Abstractions` (interfaces only, small) is accepted **only transitively inside the optional MEL adapter** (`Microsoft.Extensions.Logging.Abstractions` depends on it). It stays Rejected for core and generated code; `ledger-check`/MT-LEDGER verify the default bundle never contains it. | Keeps the adapter possible without weakening the core ledger. | Settled |
| **DEC-52** | **CI stage names** are `CI-0 … CI-8` (formerly `S0…S8`) so they cannot be confused with spike IDs S1–S9. | Naming clash. | Settled |
| **DEC-53** | **Spike policy:** a spike exists only when something must be built and run or measured. Doc lookups (`cf workers secrets update --help`, Build Output docs at `cf` GA) are documentation tasks with an owner phase. **S6 (CoreCLR-WASM) and S7 (debugging) are removed from the spike list** and kept as "Deferred investigations (not spikes)" (§12.8); the IDs S6/S7 are reserved and never reused. Promotion triggers: S6 when CoreCLR-WASM becomes the default or .NET 12 previews ship with it; S7 if US-DX-12 is promoted to Should/Must. S2, S3, S5, S8, S9 start after S1. | Keeps P0 to what needs measuring. | Settled |
| **DEC-54** | **VS/VSIX is post-POC; see [03-vs-spec.md](03-vs-spec.md).** The VSIX deliverable (D6), the VS-only stories, spike S4, the VSIX tests (VT-*), CI-5 and the VS rows of the compatibility matrix move to 03 with their IDs kept; 00–02 keep one-line pointers. The user's original File → New Project / Add → … requirement is delivered in 03. | No VS 2026 or Windows agentic environment is available for the POC. | Settled |
| **DEC-55** | **POC developer experience = VS Code + `dotnet new` on macOS** (Windows/Linux via the CLI where cheap). The "Add Worker / Durable Object / Workflow / D1 migration / Binding" experience is delivered as `dotnet new` item templates (`cfworker-handler`, `cfdurableobject`, `cfworkflow`, `cfmigration`, `cfbinding`; the first was `cffunction` before v0.6, DEC-61); the project template ships `.vscode/tasks.json`, `.vscode/launch.json`, `.vscode/extensions.json`. | Works on the POC machine; shares all template assets with the later VSIX. | Settled |
| **DEC-56** | **VS Code extensions:** the template recommends the open-source C# extension `ms-dotnettools.csharp`, which is sufficient. C# Dev Kit (`ms-dotnettools.csdevkit`) is optional and documented with its licence caveat (Visual Studio Community licence terms). | Avoids a licence surprise. | Settled |
| **DEC-57** | *Defined in [03-vs-spec.md](03-vs-spec.md) §4.1:* VisualStudio.Extensibility (out-of-proc) primary, in-proc VSSDK fallback (provisional; S4). | Post-POC. | Provisional; S4 |
| **DEC-58** | **API identity: Functions-inspired, Cloudflare-named.** The API takes inspiration from Azure Functions (isolated) — a familiar shape of method attributes, a context object, a `Program.cs` builder, middleware and typed bindings — but has its own Cloudflare identity and semantics; it does not copy Azure names or promise a percentage of surface compatibility. Confirmed naming map: `[Function]` → `[CloudflareWorker("Name")]` (`CloudflareWorkerAttribute`); `FunctionContext` → `WorkerContext`; `[HttpTrigger]` → `[HttpRoute("GET", "route/{id}")]` (`HttpRouteAttribute(string method, string route)`, both positional, `AllowMultiple` so several `[HttpRoute]` attributes give several methods); `[CronTrigger]` unchanged; `[QueueTrigger]` → `[QueueConsumer("jobs")]`; `HttpRequestData`/`HttpResponseData` → `WorkerRequest`/`WorkerResponse`; `WorkersApplication`/`WorkersApplicationBuilder` → `WorkerApplication`/`WorkerApplicationBuilder`; `DurableEntity<TState>` → `DurableObject<TState>` (DEC-59). "Routes", "Cron Triggers" and "Queue consumers" are Cloudflare product vocabulary. `UseMiddleware<T>`/`UseWhen<T>`, `Program.cs` and the `QueueOutput` attribute keep their familiar names on purpose. **Amends:** DEC-10 (own HTTP types, re-justified), DEC-33 (`HttpStatusCode`, re-justified), DEC-49 (cancellation token on `WorkerContext`), DEC-55 (item template name), DEC-09 (builder name), DEC-36 (stub types unchanged); replaces goal G2 in the brief. The Azure → Cloudflare mapping is §8. | Own identity and vocabulary; Azure remains the documented bridge for porting. | Settled |
| **DEC-59** | **`DurableObject<TState>` is the stateful variant of the plain `DurableObject`** (it derives from it; formerly `DurableEntity<TState>`). The typed value is exposed as `Data` because `State` already names the platform `DurableObjectState` on the base. Loaded lazily, JSON-persisted under a reserved KV key, saved after each public call; plain `DurableObject` members remain available (§7.5). Test suite UT-DO-ENTITY → UT-DO-STATEFUL. | Removes the Azure-shaped class name without a second hierarchy. | Settled |
| **DEC-60** | **Porting analyzer `CFW0018` is a Should (US-GEN-06).** A syntax-only analyzer flags Azure Functions names (`[Function]`, `[HttpTrigger]`, `[QueueTrigger]`, `[TimerTrigger]`, `FunctionContext`, `HttpRequestData`, `HttpResponseData`, `FunctionsApplication`) and a code fix renames them (and converts a 6-field `[TimerTrigger]` to a 5-field `[CronTrigger]`). Cheap because it needs no Azure symbols (name matching on unresolved identifiers). | Makes the §8 bridge executable. | Settled |
| **DEC-61** | **Item template rename:** `cffunction` → **`cfworker-handler`** (consistent with `[CloudflareWorker]`; the generated folder is `Handlers/`, the sample class `HelloHandlers`; VS "Add → Worker Function" becomes "Add → Worker Handler" in 03). Other item templates keep their names. | Consistent vocabulary. | Settled |
| **DEC-62** | **Spike outputs (user rule):** spike code lives in `spikes/SX/` (e.g. `spikes/S1/`, not `spikes/S1-loader/`) and is **kept as part of the codebase**, not thrown away; a **shared deploy harness** is in `spikes/shared/`; results are recorded in **`specs/spike-sX-result.md`**. There is no `spikes/Sn-*/REPORT.md` and no `docs/spikes/Sn.md`. | Spikes are being run now and their code is reused. | Settled |
| **DEC-63** | **Access-on-deploy (test-account rule).** Every deploy to the test account (spikes, E2E) creates a **Cloudflare Access self-hosted application and policies at the same time as the Worker**; without them the account's default Access app/policy (deny all) applies and requests fail with **error 1050**. Procedure proven in S1 ([spike-s1-result.md](spike-s1-result.md) §10 (7), (8), §8): (1) the Worker runs on a **custom domain `<worker>.<domain>` with `workersDev: false`**, not workers.dev; (2) the Access application and policies are **reconciled before `cf deploy`** (`cf-access-policy apply`); (3) automation authenticates with an **Access service token**; (4) a **brand-new hostname is negatively cached** by resolvers for minutes (curl exit 6 / HTTP 0), so the smoke test waits up to ~2 minutes and the harness may pin the address of a sibling custom domain in the same account; (5) **teardown order: delete the Worker first (with queues: detach the consumer → Worker → Workflow → queue → Access → D1; `[10064]` a consumer Worker cannot be deleted, `[11005]` a bound queue cannot be deleted), then remove Access, then verify by exact name with complete paginated listings** (Workers, Access apps, policies, custom domains; the shared service token is kept by design). **The test-account API token needs the permission "Access: Service Tokens Write" (and read)** in addition to Access apps/policies, otherwise creating the service token returns 403 / code 1010 and listing returns empty; until then the harness falls back to the developer's `cf auth login` profile. This is a rule for the test account used by spikes and E2E and an **input to the product's deploy story**: whether `cf deploy` templates should offer optional Access provisioning post-POC is OQ-22. | Test-account behaviour discovered while running spikes. | Settled |
| **DEC-64** | **Loader patch set as a formal packaging step (S1, S11).** The packaging task applies **P1–P6, P5b and B1** to the runtime pack's `dotnet.js` / `dotnet.runtime.js` / `dotnet.native.js` and to the boot config (table in §6.1 rule 2). **(a) Each patch asserts its exact match count per tested runtime version**, from a table keyed by runtime-pack version (a count of `0` is valid, for example P1 on .NET 10); **ranges are not allowed**; a failed assertion is build error **`CFW2011`** naming the patch and the file, never a silent skip. **(b) Post-conditions** after patching assert that forbidden constructs are absent in all three files (byte-compile, `new Function`, `new WebAssembly.Module(`, literal Node `import()` in loader and runtime, Node `import("module")` in the glue); a failure is `CFW2011` naming the post-condition. **(c) Capture lint (static, run in the SDK's own CI under MT-LOADER-PATCH, not in user builds):** a replacement may contain 1–2-character identifiers only as capture references. **Limits:** it flags every 1–2-character identifier (a legitimate short local such as `fn` or `id` is a false positive), and it misses minified names of 3 or more characters, a wrong capture group and any non-identifier assumption; the canary's functional smoke test is the backstop. A lint failure is a `CFW2011`-class CI error. **(d)** P5b (literal Node `import()` in `dotnet.runtime.js`) joins the set; **the patch table in §6.1 rule 2 is the single definition of the patches and their per-version counts.** P7–P9 were S1 diagnostics/audit shims and are not shipped. **(e) S10 adds the scheduler-hook layout assertions A1–A9** (`spikes/S10/scripts/assert-runtime.mjs`): A1–A6 check the timer-scheduling layout, and **A7–A9 check that the glue exports `Module.runtimeKeepalivePush`, `Module.runtimeKeepalivePop` and `Module.maybeExit`** (a missing export fails the build or, in the host, the install). Each asserts its exact count per tested version (A4: 3, every other: 1) and fails with `CFW2011`; A5/A6 use the shape-tolerant patterns (optional whitespace, either quote style) so that the relinked and the prebuilt glue both pass (S11 §9). **(f) Distribution model: patch in place at build time, plus the tested-version list (`CFW2008`) and a CI canary.** Pre-patched files cannot be shipped generically because `dotnet.native.js` is relink output (DEC-48); **pinning and shipping pre-patched files is the fallback**, triggered by a *judgement call* (no data supports a number): the canary shows two servicing releases breaking the patch set within one release cycle. **(g) Supported runtimes:** the patch set is validated for the tested-version list only; **the initial list is .NET 11.0.0 (single-thread Mono, relinked glue)** (also the `CFW2008` list), and **.NET 10 is not a supported target**. **Evidence only:** an adapted set passed P1–P6, B1 and a `cf dev` hello and async smoke test on .NET 10.0.9 and 10.0.14 (the 10.x B1 inputs came from SDK 11.0.100; a relinked 10.x glue and a real SDK 10 were not available). Measured (S11): a **major** version broke 5 of 6 required patches (P2 silently: its count passed and the first request returned 500) and added an uncovered Node `import()` site; the one **servicing** pair (10.0.9 and 10.0.14) was patch-neutral (**n = 1: not evidence that servicing releases are safe**). Runtime upgrades are expected to break patches (S1 saw the prebuilt glue with a different minified shape). | The stock loader compiles from bytes, uses forbidden APIs and imports Node-only modules. *S1: [spike-s1-result.md](spike-s1-result.md) §3, §10 (1); S11: [spike-s11-result.md](spike-s11-result.md) §5, §9, §10, §12; S10: [spike-s10-result.md](spike-s10-result.md) §14.7, §15.7.* | Settled |
| **DEC-65** | **Host-shim request linger and async-call lock.** Mono's zero-delay timeouts must fire before the request context ends. Without a linger, every async .NET continuation after the first request hangs ("Worker's code had hung and would never generate a response"); a `waitUntil` started *before* the handler does not work. **Sequential case (S1, S2, S5):** `ctx.waitUntil(new Promise(r => setTimeout(r, 0)))` in a `finally` block after the handler is required for `fetch` and `queue` (deployed) and `scheduled` (local proof only); a Workflow step needs it only under `cf dev`; DO RPC, DO `fetch` and DO `alarm()` do not need it (verified). **Overlapping case (S10): the one-macrotask pump is not sufficient on stateless entry kinds** (K concurrent async calls give 1 success and K−1 failures, and the isolate can stay poisoned for ≥ 29 minutes), and the one-macrotask linger is itself unsafe under overlap. The host therefore uses (a) the **per-isolate call lock of DEC-69** around every async managed call, in every entry kind including DO classes, and (b) a **linger until Mono is idle** (≤ about 200 macrotasks) instead of one macrotask; DO classes keep the idle-aware linger because every DO lock measurement ran with it (the lock without the linger in a DO was not tested; the DO exemption can be restored if a later test shows it unnecessary). Sync calls bypass the lock. The generated host also carries the **scheduler fallback of DEC-69**. Tests **WT-ASYNC-SEQ** (no awaited I/O after the managed call returns) and **WT-ASYNC-PAR**. | Observed hang in S1; per-kind results in S2 and S5; overlap failure S5, mechanism and fix S10 (§4, §5, §10, §14.1). *S1: [spike-s1-result.md](spike-s1-result.md) §4a, §8 (8), §10 (4); S2: [spike-s2-result.md](spike-s2-result.md) §6; S5: [spike-s5-result.md](spike-s5-result.md) §5.* | Settled (sequential; overlap per DEC-69: Worker `fetch` and DO; other entry kinds OQ-31) |
| **DEC-66** | **AOT is an opt-in for the POC; off by default. Confirmed by the user (2026-11-26).** `CloudflareAot` (default `false`) → `RunAOTCompilation=true`; it needs the `wasm-tools` workload (already required, DEC-48). Measured (S2 §14, S9): hello gains nothing; Orders cold CPU p95 falls **9 to 18 %** in IAD (the binding region; −9 % against the pooled interpreter data, −18 % against the first batch; AOT in IAD is one batch of 10, provisional) and 61 % in AMS, 1 MiB STJ deserialise is 6–19× faster, and Startup Time rises ≈ +25 ms (p95 71, max 98). Upload grows to 7.17 MiB (hello) and 9.45 MiB (Orders), 10.79 MiB for the Counter, all far inside the **32 MiB** budget, so AOT has no separate size or cold-budget line any more (§5.2; the earlier 8.0 / 10.5 MiB AOT budgets are gone). **The full trade-off table, when to turn it on or off and the symptom → action table are in §13.5.1** (user-facing docs content, written for when things go wrong). **Discoverability, so that the default does not hide the benefit:** (a) the `cfworker` template has an **`--aot`** option that sets `CloudflareAot=true` (the template README names it; test TT-AOT); (b) a **build-time hint `CFW2012`** (Info, never a warning or error, suppressible by `NoWarn=CFW2012` or `CloudflareAotHint=false`) tells a project that builds with AOT off and uses STJ source generation that AOT may cut its JSON CPU. Trigger (deterministic, syntax-level): the project declares a `JsonSerializerContext` with `[JsonSerializable]` (there is no generated context). It is a proxy: STJ source generation is the only JSON path for user payloads (DEC-11), and the build cannot know payload sizes, so the hint is advisory, shown once per build, and only when `CloudflareAot` is unset. Test MT-AOT-HINT. | AOT helps CPU-heavy Workers and costs size and startup; the default stays small. | Settled (POC) |
| **DEC-67** | **Heap and GC defaults (S8).** `MONO_GC_PARAMS=nursery-size=2m` (chosen on memory evidence only; CPU differences are within platform noise); **no `soft-heap-limit`** (no measurable benefit); **default initial heap** (32 MiB), `CloudflareHeapInitialMB` allowed 1–64 (128 MiB instantiates and serves, 160 MiB and 192 MiB fail at instantiate in a deployed isolate and leave it dead); **no max-heap cap by default** (`CloudflareHeapMaxMB` and `CloudflareGcMaxHeapMB` are opt-in and documented as "turns exhaustion into a dead runtime, not an OOM": arrays raise a catchable `OutOfMemoryException`, small-object growth is a fatal Mono abort). The SDK writes only whitelisted keys (`CloudflareGcNurseryMB`, and the opt-in limits): `mode=`, `minor=split` and `major=marksweep-conc` abort runtime start on wasm. **`GC.Collect()` is an app option, not an SDK default** (one full GC per call; lowers the peak by about one growth step after a large transient operation). The platform did not enforce 128 MiB linear memory in S8 (served 138 and 165.6 MiB; a single request past 238 MiB gave 503 `error code: 1102`, `exceededMemory`); these observations are **non-contractual; the memory budget is 64 MB (50 % of 128 MB, DEC-37)**. Linear memory grows in 20 % steps that never shrink and is 2–3× the live managed heap (1.4–2× for byte arrays). *[spike-s8-result.md](spike-s8-result.md) §1, §9.* | Memory evidence; DEC-48. | Settled |
| **DEC-68** | **Dead-runtime recovery.** A .NET runtime that exits (fatal GC abort, failed instantiate, `ExitStatus`) **stays dead for its isolate and the platform does not recycle it** (76 of 76 sequential probes over 318 s failed; `/reinit` fails the same way). The host detects it (error text `Program terminated with exit(1)` or `Runtime module already loaded`), sets a module-scope "poisoned" flag so later requests fail fast, answers the failing request with a structured 500 (a `HostException` subtype `DotnetRuntimeDeadException`, §6.6) and **forces an isolate recycle**. Per entry kind: Worker `fetch` and `queue` end the isolate after the response with a deliberate JS-memory allocation in `ctx.waitUntil` (the next request is a fresh isolate; recovery proven); a **DO** does the same inside the DO, and **`ctx.abort()` does NOT recover it** (the isolate and loader state survive); a **Workflow** entry is **untested** (expect the Worker row). **Bystander effect (observed, S10):** in-flight requests on the recycled isolate fail (DO: 2 of the 3 calls issued during the recycle fail with `Durable Object's isolate exceeded its memory limit and was reset`; Worker: `error code: 1102`); the next request lands on a fresh isolate and works. **The DEC-69 `runtime-suspect` state reuses this flag and recycle** (trigger: a lock holder that never completes, not an `ExitStatus`; it is not a `DotnetRuntimeDeadException`). The allocation relies on platform limit enforcement; replace it if a supported isolate-retire API appears. Risk TR-20; test WT-DEAD-RUNTIME. | S8 §6, §9. | Settled for Worker and DO; Workflow untested |
| **DEC-69** | **Per-isolate .NET call lock (`mutexfifo`) with a scheduler fallback: SETTLED for Worker `fetch` and Durable Objects; other entry kinds (`alarm`, `queue`, `scheduled`, Workflow) per OQ-31.** Overlapping async managed calls on one stateless isolate fail (K−1 of K) and can poison it for ≥ 29 minutes. **Cause (empirical, S10 §4):** Mono multiplexes managed timers over **one** native timer armed by the first overlapping request; a request that awaits a promise created in its **own** context is cancelled by workerd as "hung" (waiters 0/114 deployed; such requests own no Mono timers, but that is **not shown to be causal**, because waiters of a shared promise own none either and survive, S10 §4.1), whereas one that awaits a promise created by **another** request survives (112/112). *Why* workerd does this is unknown; it is not a cross-request settle problem. **Fix:** the generated host takes a **module-scope (per-isolate) FIFO lock around every async managed call, in all entry kinds, Durable Object classes included** (DOs: S10 saw no failure without it, but S2 saw shared DO isolates, the exemption is unexplained and shared-isolate DOs were tested only locally). Mechanism: FIFO tickets; waiters poll in their own request; the holder's request runs a **heartbeat**; an **orphan rule** (silence measured over on-time waiter polls, cleared when the heartbeat resumes) can never release a live holder: **no re-entry outside orphan releases** (`liveReentries` 0), with the CPU-stall test as the evidence for the orphan rule itself (a live holder whose heartbeat is silenced for 2× the stale interval is never released by the live-holder-safe rule, while the old rule re-enters 6 times); release does not depend on a promise created by the holder's request; **rescue** of Mono timeouts workerd cancelled; **linger until Mono is idle** (DEC-65); **lock timeout and hold timeout** (defaults **30 s lock, 60 s hold**; `CloudflareLockTimeoutMs`, `CloudflareHoldTimeoutMs`; S10 recommends this so that waiters give up with 503 before the isolate is judged suspect; **the 60 s hold value is provisional and not measured: S10's runs used 30 s / 30 s**; trade-off: a legitimate call longer than the hold timeout with a waiter queued marks the isolate suspect and recycles it, which fails in-flight bystanders, so raise the hold timeout for long async calls), whose expiry returns **503 + `X-CFW-Reason`** (`lock-timeout`, `runtime-suspect`, `lock-reentry`); a hold timeout or suspect state **reuses the DEC-68 poisoned flag and isolate recycle**. Sync calls bypass the lock. The lock **cannot be narrowed to pure-.NET async**: async C# that awaits a real host `fetch` fails exactly like the timer case without it (0/20 bursts OK at K = 8) and works with it (40/40). **No per-DO-class opt-out** (the DO exemption is unexplained, S2 saw DO instances share an isolate, and workerd #7517 describes a DO abort when an idle DO's promise settles during another request). **Cost: DEC-70. Not shipped:** `ctx` per-request loop driving, `keepalive`, `mutex`, `mutexpoll`, `mutexlinger`, `gate` (`blockConcurrencyWhile` around calls hangs). **Scheduler fallback (S10 round 3).** After a client disconnect Mono can arm a background job from a continuation that belongs to no request; workerd refuses it with `Disallowed operation called within global scope`; Mono then never schedules again and the next async call is cancelled as hung (`error code: 1101`; 5 of 5 harvested incidents). The generated host wraps the runtime's timer entry point (`Module.safeSetTimeout`): it catches **that exact refusal only and rethrows everything else**, keeps the entry under a fake handle and fires it from a live context (waiter poll, post-handler linger, the lock holder's heartbeat); the glue's **keepalive stays balanced** (*modelled host-side, not measured against Emscripten's counter, which is a closed-over variable*); fake entries run through a `callUserCallback` equivalent and **a thrown `ExitStatus` is counted, always logged, and feeds the DEC-68 dead-runtime path**. Result: 0 hangs in 90 deployed attempts after the fix, from 5 of 30 attempts failing before. **Build stamp:** the generated host carries a build stamp (sha256 of the host files; reported in the lock summary and `/info`) that the deploy step checks against the Worker folder and aborts on a mismatch (§9.2). **Closure of the former conditions (S10 round 3, §15):** **C1 closed:** on the final-build hosts (build `405eadbd5e1bb7fa`) soaks of **3,000 local and 3,900 deployed K = 16 bursts and 400 deployed K = 64 bursts** gave 0 failed requests, 0 stuck holders, 0 live re-entries and balanced keepalive (the shipped build adds only the install-time export check for A7–A9). **C2 closed:** every failure of the final build is the intended `1102` recycle; **of 42 failures, 36 were attributed to an isolate, 0 of those on a neighbour isolate that had never carried a stuck call or a recycle, and 6 were unattributed** (so "0 neighbour harm" is stated for the attributed failures only); control (a) shows that **without the recycle a suspect isolate stays in rotation and fails up to 25 % of probes, so the recycle stays**. **Limits that stay in the decision:** two unexplained stuck-holder events of earlier builds (none in the 6,900 final-build K = 16 bursts); the **60 s hold default was not measured** (S10 tested 30 s); deployed stateless **init-abort coldness is unproven**; `alarm`, `queue`, `scheduled` and Workflow entries are untested (OQ-31); the deployed runtime version is not observable (local workerd 1.20261123.1). Test: WT-ASYNC-PAR. Evidence: [spike-s10-result.md](spike-s10-result.md) §1, §4, §5, §7, §8, §10, §15. | Overlap is ordinary load for Workers; the lock is correct where nothing else was. | Settled (Worker `fetch`, DO); OQ-31 |
| **DEC-70** | **Async .NET work is serialised per isolate; scale comes from more isolates, not concurrency within one.** Latency of the last of K overlapping async calls ≈ K × call time (K = 16 and a 100 ms call: ≈ 0.9 s p50, 1.7 s p95); per-isolate async throughput ≈ 1 / call latency (≈ 18–21 req/s for a 50 ms call or a 46 ms `fetch`, ≈ 2 req/s at 500 ms); DO async throughput drops ≈ 13× (221 req/s without the lock against 16–19 with it, local, C = 16). **Sync calls are unaffected** (≈ 300 req/s locally). Design and docs say so: keep async managed calls short, do real I/O through the host in one batched call (DEC-13), prefer sync handlers for CPU-only work, and rely on the platform's isolate fan-out (stateless isolates and DO names) for parallelism. Documented limitation, not a defect. [spike-s10-result.md](spike-s10-result.md) §5.4, §5.6. | Measured cost of DEC-69. | Settled |
| **DEC-71** | **Interop marshalling (fixes §6.2/§6.3).** `Task<byte[]>` is **not** a legal JSExport/JSImport type. **Async JSExports return only `Task`, `Task<int>` or `Task<string>`.** Byte and frame results are **pulled synchronously**: an async entry returns `Task<int>` (a *result id*) and the host then calls the sync JSExport `byte[] TakeResult(int id)`; a sync entry returns `byte[]` directly. **Async JSImports** (D1, KV, R2, fetch, DO stub, step) return `Task<int>` (a host *result id*); .NET pulls with sync imports `byte[] TakeBytes(int id)` and, for typed columns, `int[] TakeI32(int id, int col)`, `double[] TakeF64(int id, int col)`, `string[] TakeStr(int id, int col)`, plus a **schema frame** (`byte[] TakeSchema(int id)`: row count, column names and kinds per result) so that the column layout is data-driven (fixes S9's hard-coded schema). **Marshalling rules:** arrays only for `byte`, `int`, `double`, `string` and `object`; **no `long`, `bool` or `char` arrays**; `long` scalars need `[JSMarshalAs<JSType.Number>]` and the DEC-27 \|v\| ≤ 2^53 check; `JSObject` stays internal (§6.4). **The JSExport `Entry` lives in `Cloudflare.Workers.dll`**, because the JSImport/JSExport generator cannot see our generated code, so entries cannot be generated into the user assembly; the host uses `getAssemblyExports("Cloudflare.Workers")` (never the main assembly name). **To be proven in P1 (first P1 exit item): a library-assembly JSExport survives trimming and is reachable from the host.** **Fallback:** a hand-written thin `[JSExport]` shim shipped as a **source file into the user project** by the SDK (`Compile Include`), calling the same `Entry` methods. Evidence: S1 (`[JSExport]` in the main assembly), S9 (typed-column handoff). | JSExport/JSImport type rules; DEC-13, S9. | Settled; library-JSExport trimming **to be proven in P1** |
| **DEC-72** | **`Env` across assemblies.** The library has `public abstract class WorkerEnv` (holds the env handle and the binding lookup). The user's `[WorkerEnv] partial class Env` **derives from it** (the generator emits `: WorkerEnv` and the property implementations). `WorkerContext` exposes **`WorkerEnv EnvBase`**, and the generator emits a **C# 14 extension property `Env` on `WorkerContext`** returning the user's `Env`. **`DurableObject` and `DurableObject<TState>` take only `DurableObjectState` in their base constructor**; user DOs that use bindings receive `Env` by primary constructor: `partial class Counter(DurableObjectState state, Env env) : DurableObject(state)` (omit `env` when unused: CS9113). The same for `Workflow<TIn,TOut>`: the base has no `Env`, the user class takes `Env` by constructor (`partial class OrderWorkflow(Env env) : Workflow<OrderInput, OrderResult>`) and the generator constructs it. Updates §7.1, §7.2, §7.5, §7.6 and §8. | A library cannot name a type defined in the user assembly. | Settled |
| **DEC-73** | **Call-lock re-entry, lending and Workflow parking (PROVISIONAL; deployed P3 leg and Workflow cases pending).** The DEC-69 lock is held until the managed `Task` completes, so a Worker → DO stub call where both share the isolate (always under `cf dev`; S2 saw 2 of 90 deployed) and a Workflow run parked on a platform `step.*` call would **deadlock or starve other requests**. **Logical-call tokens:** every managed call carries a token; calls made inside the same invocation run under the parent's ticket (**re-entrant**). **Cross-invocation nested calls (DO stub RPC/`fetch`; lock lending scoped to the outbound call):** while the holder is parked on an outbound host call that can re-enter the isolate, a call that arrives in the same isolate **naming that holder as its parent** may run under a **lent ticket**; any other call queues. Tokens are `<isolateId>:<holderId>:<128-bit nonce>` (nonce minted at acquire, inside a request, never at module scope); **managed code passes its `AsyncLocal` invocation token on outbound imports** and **the host parks and lends only for the current holder\'s own token** (constant-time comparison; a finished holder lends nothing; stale or forged tokens park nothing); the **inbound `x-cfw-parent` is validated, then stripped before managed code sees it** (isolate, holder and nonce are checked; a forged or foreign tag queues; the Worker `fetch` entry honours a **validated** tag for lending, IMP-72; the DO entry reads it only as a candidate that is validated and never forwarded to managed code). **The lock token travels to a bound Worker (service binding, `serviceFetchStart`) and to a DO (`doFetchStart`) as `x-cfw-parent`; that is safe because a token is valid only for a parked holder in the same isolate and carries a 128-bit nonce**. **Park cap:** parked time on **outbound calls** is capped by **`CloudflareMaxOutboundParkMs`** (default 30000): past the cap it counts as active again (hold timeout, suspect, recycle) while lending keeps working. **Workflow runs, as built (P4, IMP-61, IMP-65): release, not lend.** While parked on a `step.*` platform call (`step.do` awaiting the platform, `step.sleep`, `step.sleepUntil`, `step.waitForEvent`) a run **releases** the DEC-69 lock, **but only when it is quiescent:** after the managed code has yielded and **one bounded wait of about 100 ms for Mono\'s bookkeeping timer**, there are **no pending Mono entries** and **no outstanding non-step host imports** (fetch, D1, KV, queue, DO). **Otherwise the run KEEPS the lock while parked and lends it to its own `RunCallback`s** (a kept lock while waiting for an external event blocks other requests, by design). **Resume re-acquires at the head of the FIFO with no lock timeout**; if the runtime is **suspect, dead or recycled while parked, managed code is never resumed** and `run()` rejects with a **retryable error** so the platform replays the run (`cf dev` fails the instance with that error instead of replaying it). **Nothing polls while parked.** **Parked time is excluded from the hold timer, and Workflow parks are uncapped** (a sleep can last days; `CloudflareHoldTimeoutMs` measures active managed time only). Step callbacks are ordinary calls that take the lock (or run under the kept ticket); `Task.WhenAll` of steps cannot deadlock because after a resume the run lets the lock go again as soon as the managed code has yielded while another of its steps is outstanding. Counters in the lock summary: `parks`, `refusedParks`, `lendings`, `maxNest`, `wfParks`, `wfResumes`, `wfReparks`, `wfKept`, **`parkedWithMono`** and `parkedWithImports` (released with work pending: **asserted 0**), `keptWithMono`, `keptWithImports`. **Test WT-ASYNC-NEST** (§14.7). **Status of evidence:** lending is implemented and WT-ASYNC-NEST passes under `cf dev`; unrelated requests queue behind a parked **DO** tree (they are not lent the ticket); the **parked-time exclusion is unit-tested only**; **deployed lending is not exercised** (0 of 1,200 Worker/DO pairs shared an isolate, §20.4). **Fallback if lending proves unsafe deployed:** same-isolate Worker → DO async calls are supported **only under `cf dev` via lending and documented as a dev-only path**, and deployed same-isolate DO sharing (rare) gets **503 `X-CFW-Reason: lock-reentry`** after the lock timeout. Risk TR-25. | S10 lock semantics; Workflow callbacks re-enter .NET by design (DEC-28); a run can park for days, so lending the ticket would queue every unrelated request behind a sleep. | Provisional (deployed P3 leg; Workflow deployed cases) |
| **DEC-74** | **DO init.** `blockConcurrencyWhile` wraps **only the JS-side runtime readiness** (`ensureRuntime`), **never a managed call** (S10 §5.7: it hangs). `OnInitAsync` runs as a **once-per-object, lock-protected "ready" promise awaited at the start of every DO event** (RPC, `fetch`, `alarm`, WebSocket events). Fixes §3.3 step 1, §7.5, the DEC-15 wording and US-DO-01. | S10 §5.7 (`blockConcurrencyWhile` around managed calls breaks). | Settled |
| **DEC-75** | **Host contract and shipped surface (replaces the §6.1 sample).** The contract is `spikes/S10/worker/host.mjs` (`run()` at line 751), reduced to the shipped surface: a **per-entry-kind table** in §6.1 (sync/async chosen by the generator from the handler return type; lock; linger; pump; cancellation source; failure mapping), the **503 response** (`X-CFW-Reason`, `Retry-After: 1`, small `application/problem+json` body), **HTTP routing is two-step: the sync `Entry.Route(method, path)` returns the handler index plus an async bit (negative = 404/405), so the host chooses sync (no lock) or async (lock) before calling the handler; DO RPC and the other kinds take the async flag from the manifest (`"async": true\|false`)**; and DO RPC failures crossing as **`CFW:<reason>:` message text** that the stub re-maps to `DurableObjectException` carrying the reason. **Shipped:** only `mutexfifo`, heartbeat, orphan rule, scheduler fallback, linger, recycle, build stamp. **Not shipped:** test hooks (`hostConfig.sim*`, zombie, the `mode` switch, trace); the test build may include a **guarded test-hook module**. **Dispatcher registration:** the generator emits a **`[ModuleInitializer]` in the user assembly** that calls `Entry.Register(dispatcher)` in the library (`Entry` is public for the generated wrappers but `[EditorBrowsable(Never)]`, documented as infrastructure and listed in `PublicAPI.Shipped.txt` as such); the host calls **`runMain()` once after `create()`** so that the user assembly loads and `Program.cs` runs; `WorkerApplication.Run()` returns immediately and only validates the registration. **There is no `Entry.Init`.** **Global scope:** the host does not call `Math.random()` or `Date.now()` at module scope (the S10 host did and deployed; evidence only); isolate ids are created lazily. Assertions A1–A9 are rows of the §6.1 patch table. | S10 host, S1 global-scope audit. | Settled |
| **DEC-76** | **Packaging tools are Node `.mjs` files shipped in the SDK package, invoked by MSBuild `Exec` targets** (Node LTS is already a prerequisite for `cf`; tools: `cfw-stage`, `cfw-scan`, `cfw-config`, `cfw-report`, `cfw-stamp`, `verify-stamp`; §9.1). They are the hardened ports of `spikes/S1/scripts/{patches,stage}.mjs`, S11's adapted patterns, post-conditions and capture lint, S10's assert and stamp scripts, and `spikes/shared/cli/cfw-scan.mjs`. **No C# task assembly in the POC:** targets pass inputs on the command line and fail on the exit code; tools print the canonical MSBuild format `file(line): error CFW2011: …` so MSBuild surfaces diagnostics. **Node missing → `CFW2007` is a warning for `dotnet build`/`test` (no regeneration of `cloudflare.dotnet.ts`) and an error at publish.** **Manifest route (final):** the generator emits a generated C# file containing the manifest JSON between `/*cfw-manifest-start*/` and `/*cfw-manifest-end*/`; the SDK sets `EmitCompilerGeneratedFiles=true` and `CompilerGeneratedFilesOutputPath=$(IntermediateOutputPath)generated`; the Node tool reads the manifest from that file. *Rejected: reading the attribute from IL (fragile).* **The same Node tool writes `cloudflare.dotnet.ts` after `CoreCompile` on every build** (DEC-07, DEC-38). **The Wrangler-bundle scan moves to a `cf build` step in the deploy script and CI** (it cannot run inside `dotnet publish`). **The build stamp is verified by the template's npm `predeploy` script** (§9.1 step 6a, §9.5). §11.2 is amended (no network; the only process is the offline Node packaging tool, plus explicit opt-in `cf` targets). | Simplest robust route without a C# task assembly. | Settled |
| **DEC-77** | **Host source.** The host is **hand-written ESM `.mjs` with `// @ts-check`** (type-checked by `tsc --noEmit` in CI when TypeScript is available; optional for the POC). **No esbuild and no TypeScript build.** Generated files: `boot.generated.mjs`, `build-info.generated.mjs`, `worker.mjs`. The JS cap is **≤ 96 KiB (planned ≤ 64 KiB → actual 67.7 KiB at P3) for `host.mjs` + `host-entries.mjs` + `host-imports.mjs` + `worker.mjs`, unminified** (§5.2; supersedes the earlier 40 KiB and "~25 KB target"); P1 measures it. `worker.mjs` is generated from `host/worker.template.mjs` (named placeholders, §6.1). | Fewer moving parts; S1/S10 hosts are plain `.mjs`. | Settled |
| **DEC-78** | **Generated config fragment shape (S5).** `cloudflare.dotnet.ts` exports **functions of the worker name**: `export const generated = { entrypoint, env: (worker) => ({…}), exports: (worker) => ({…}), triggers: (worker) => [...] }`, with `entrypoint = "./bin/worker/worker.mjs"` (generated, derived from `CloudflareWorkerDir`). `bindings.durableObject({ worker, exportName })` and `bindings.workflow({ name, worker, exportName })` **always pass `worker`** (required in cf 1.0.0-rc.5). **Renamed tombstones keep `storage`** where the platform needs it. **Queue names per environment (DX round): the fragment's `queueName(declared)` reads `CFW_QUEUE_<NAME>` and passes a `CFW_QUEUES` map to the host (§9.2).** **cf 1.0.0-rc.5 binding facts (P2, P5):** a service binding is `bindings.worker({ worker })` (IMP-72); `bindings.kv()` takes no name option (only `id`), `bindings.r2({ name })`, `bindings.queue({ name })`; `triggers.scheduled` once per distinct cron (sorted); `triggers.queue({ name, maxBatchSize, maxBatchTimeout, maxRetries, deadLetterQueue? })`. The user `cloudflare.config.ts` declares `const NAME = "orders"` and spreads `generated.env(NAME)`, `generated.exports(NAME)`, `generated.triggers(NAME)`. Samples in §9.2 follow `spikes/S5/cloudflare.dotnet.ts` and `spikes/S5/cloudflare.config.ts`. | S5 ran this shape against cf 1.0.0-rc.5. | Settled |
| **DEC-79** | **POC CI = local Node scripts.** `eng/ci.mjs` runs stages **CI-0…CI-4** on macOS, each step with a **hard timeout**; `eng/test.mjs --layer …` replaces `eng/test.ps1`. The repo remote is GitLab (`gitlab.cfdata.org`), so a `.gitlab-ci.yml` is an **optional example, not a gate**; the GitHub Actions and Azure Pipelines YAML in §10.4 are **user-facing samples in docs, not project CI**. Dependabot and CODEOWNERS are post-POC. | The POC runs on one macOS machine. | Settled |
| **DEC-80** | **POC implementation scope, phase exits and definition of done** (§20 and brief §8): P1 walking skeleton, P2 data and bindings, P3 DOs, P4 Workflows, P5 tooling, P6 samples (adds `samples/Todo`, the model sample, and a DX feedback record). **POC done =** the Musts of P1–P5 pass their automated tests on macOS; Todo and Orders run under `cf dev`; hello and Todo are deployed to the test account with Access (DEC-63) and torn down. DocFX site generation, the MEL adapter, VSIX and every post-POC item are out of POC scope; the Musts that are therefore only partly met are listed in §20.4 as deviations. | Makes the spec buildable. | Settled |

## 3. Architecture

### 3.1 Overview

```
        Cloudflare edge (workerd isolate, 128 MB, 1 s global-scope startup)
┌──────────────────────────────────────────────────────────────────────────┐
│  worker.mjs (generated JS shim)                                          │
│   ├─ export default { fetch, scheduled, queue }                          │
│   ├─ export class Counter extends DurableObject { … }   (one per DO)     │
│   └─ export class OrderWorkflow extends WorkflowEntrypoint { … }         │
│            │ calls                                                       │
│            ▼                                                             │
│  host.mjs (hand-written host: host + entries + imports, ≤ 96 KiB total)    │
│   ├─ imports dotnet.native.wasm  → WebAssembly.Module (bundled)          │
│   ├─ imports assemblies (dotnet/managed/*.bin as ArrayBuffer)            │
│   ├─ runtime init via patched loader create(); no compile-from-bytes     │
│   ├─ setModuleImports("cfw", { d1, kv, r2, queue, do, wf, fetch, log })  │
│   └─ handle table (request/ctx/env/step handles; freed per request)      │
│            │ JSExport (int ids, string; byte[] pulled)  ▲ JSImport (ids)   │
│            ▼                                         │                   │
│  .NET (Mono, browser-wasm, single-threaded)                              │
│   Cloudflare.Workers.Internal.Entry (library) → registered Dispatcher    │
│     router → [CloudflareWorker] handlers | DO classes | Workflow classes │
│     Env (generated) → binding wrappers → IHostBridge → JSImport "cfw"    │
└──────────────────────────────────────────────────────────────────────────┘
```

### 3.2 HTTP request flow

```mermaid
sequenceDiagram
  participant C as Client
  participant S as worker.mjs
  participant H as host.mjs
  participant N as .NET Dispatcher
  participant B as Binding (D1)
  C->>S: fetch(request, env, ctx)
  S->>H: handleFetch(request, env, ctx)
  H->>H: register handles (env, ctx), read headers, buffer body (≤ cap)
  H->>N: Route(method, path) [sync JSExport → handler index + async bit; negative = 404/405]
  H->>N: HandleFetch(idx, envH, ctxH, frame) → byte[] (sync, no lock)  OR  HandleFetchAsync(idx, …) [Task<int> result id, under the lock] + TakeResult
  N->>N: route match, bind params, run middleware, construct handler (generated)
  N->>H: d1.run(bindingId, frame) [JSImport, Task<int> host result id]
  H->>B: env.DB.prepare(sql).bind(...).raw({columnNames:true})
  B-->>H: rows + meta
  H-->>N: result id; .NET pulls TakeSchema / TakeI32 / TakeF64 / TakeStr (typed columns)
  N-->>H: result id; host calls TakeResult(id) → response frame (status+headers+body)
  H->>H: free handles
  H-->>S: new Response(body, {status, headers})
  S-->>C: Response
```

### 3.3 Durable Object flow

1. Platform constructs the generated JS class `Counter` (constructor is synchronous). The constructor starts `ctx.blockConcurrencyWhile(() => host.ensureRuntime())`, which wraps **only the JS-side runtime readiness** (DEC-74; never a managed call, S10 §5.7), so no event runs before .NET is up (DEC-15). Each DO activation has its own isolate in practice and therefore its own .NET runtime (DEC-41).
2. `host-entries.createObject("Counter", ctx, env)` registers `ctx`/`env` handles and calls the sync `Entry.CreateObject(typeId, ctxHandle, envHandle)`, which constructs the C# object through generated code (`new Counter(state, env)`). **`OnInitAsync` is not run here:** it runs as a **once-per-object, lock-protected "ready" promise** (`Entry.InitObjectAsync`) that the host awaits at the start of every DO event (RPC, `fetch`, `alarm`, WebSocket events).
3. Each exposed public method on the JS class (generated from the manifest) awaits the ready promise, then calls `doRpc(handle, methodId, argsJson)` (host-entries) → `Entry.InvokeObject(objHandle, methodId, argsJson)` (sync method) or `Entry.InvokeObjectAsync(…)` (async method; the choice is the manifest `async` flag emitted into `worker.mjs`) → JSON in, JSON out.
4. Storage calls are **synchronous** JSImports (`storage.sqlExec(handle, frame)` → `byte[]`, returned directly because a sync import may return `byte[]`) because `ctx.storage.sql.exec` is synchronous; no `await` is involved so DO atomicity is preserved.
5. `fetch`, `alarm`, `webSocketMessage/Close/Error` are generated forwarding methods.

### 3.4 Workflow flow

`OrderWorkflow.run(event, step)` calls `workflowRun(typeId, event, step)` (host-entries) → `Entry.RunWorkflowAsync(typeId, envH, instanceId, timestampMs, payloadJson, stepH, token)`. In .NET, `WorkflowStep.DoAsync` registers a callback id, calls JSImport `wf.stepDo(stepHandle, name, configJson, callbackId)`; the JS side executes `step.do(name, config, async () => await host.runCallback(callbackId))`, which re-enters .NET through JSExport `RunCallback(int id)` (`Task<int>` result id, pulled with `TakeResult`) **under the parent call's ticket (DEC-73)**. On replay (after hibernation) the platform re-invokes `run()`; completed steps return their memoised value from the platform without re-entering .NET callbacks. Memoisation keys are step **names**.

### 3.5 Startup phases

workerd restricts what may run in global scope. Current error text: *"Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope."* (older wording: *"Some functionality, such as asynchronous I/O, timeouts, and generating random values, can only be performed while handling a request"*); at deploy validation it surfaces as code 10021 (the *Disallowed operation* wording is from [workerd#389](https://github.com/cloudflare/workerd/issues/389) and the [fetch page](https://developers.cloudflare.com/workers/runtime-apis/fetch); the 10021 code is listed on the [errors page](https://developers.cloudflare.com/workers/observability/errors/)). **The official docs are authoritative:** generating random values is forbidden at global scope. A secondary source ([c2cz.com](https://www.c2cz.com/2026/10/disallowed-operation-called-within.html), **verify**) claims instead that `Math.random()` works at module scope and that `Date.now()` returns 0 and `new Date()` the epoch, silently; S1 audits both claims and the design stays conservative (no random values, timers, I/O or clock dependence in global scope; §6.1 rule 4a). Mono/Emscripten initialisation may use `crypto.getRandomValues`, `setTimeout`, and read the clock (GC/timer calibration, `DateTime.UtcNow`, `Stopwatch`), and runtime init is promise-based. S1 measured what init actually needs ([spike-s1-result.md](spike-s1-result.md) §4c): runtime init calls `setTimeout(0)` (loader `create()`), `Date.now` (~41×) and `performance.now` (~8×) and nothing else — no `crypto.getRandomValues`, no `fetch`, no dynamic `import()`. The clock reads **0 at module scope** (`Date.now()`, `performance.now()`), and on a deployed Worker `performance.now()`/`Date.now()` **do not advance during CPU work**, so in-Worker timing is useless (methodology: DEC-34). Therefore:

| Phase | Work | Lazy (the only POC mode) |
| --- | --- | --- |
| 1 | Module parse and global scope: JS shim, bundled `WebAssembly.Module` compile | module scope (this is what `startup_time_ms` covers) |
| 2 | Loader `create()`: `WebAssembly.instantiate(module, imports)`, Mono runtime init, assembly load, `Main`/bootstrap registering the dispatcher | first request that needs it |
| 3 | Per-request dispatch | request |

**Decision (DEC-15): Lazy is the only mode; Eager is removed from the POC.** S1 evidence:

- **Eager fails with the stock loader.** Locally: `Error in mono_download_assets: … Disallowed operation called within global scope`, and the first request then hangs. Deployed: the deploy is accepted (no validation error, no 10021; Startup Time 47 ms and 20 ms) but requests fail with HTTP 500 *"This promise was created by a request that has since ended, so it can never settle"*. A promise created by a request that has **ended** can never settle; a promise created by another **live** request does not cancel its waiters, so concurrent first requests share the one init promise (DEC-15, S10).
- **Partial-eager is allowed but not adoptable.** At module scope `new WebAssembly.Instance(nativeModule, stubImports)` works (193 exports; deploy accepted, Startup Time 24 ms), but the runtime needs the real imports, which the Emscripten glue builds only inside `create()`, which needs `setTimeout`. It has no benefit without a loader patch that drives `create()` synchronously up to its first timer, and **S2 closed it**: `WebAssembly.instantiate` is < 2 % of init (DEC-15), so no patch was built.
- The lazy path caches a single initialisation promise in module scope and clears it on failure so the next request retries (`ensureRuntime`, §6.1).

**What `startup_time_ms` measures:** module parse + global scope only (JS shim and WebAssembly module compile), **not** .NET init, which happens in the first request and is budgeted separately as the cold-first-request budget (§5.2, DEC-37, PT-COLD). S1 observed Worker Startup Time of 14–41 ms across the 23 deploys of variants that serve (single samples).

**Plan implication:** init counts against the first request's CPU time, so the Free plan (10 ms) is **not viable**; **Paid is the supported baseline** (DEC-16). Isolates are short-lived (DEC-41; DO instances usually, but not always, get their own), so every cold isolate — stateless Worker, DO activation, or a hibernated WebSocket DO waking — pays the start. Cloudflare memory snapshots are **not available** (DEC-43); startup cost is a permanent constraint and the answer is size, trimming and lean init (if that changes, revisit).

### 3.6 Concurrency model

- One thread per isolate. Concurrent requests interleave only at `await` points where a JS promise is pending.
- .NET code MUST NOT block waiting for async work: `.Result`, `.Wait()`, `GetAwaiter().GetResult()`, `Thread.Sleep`, `ManualResetEvent.Wait` deadlock a single-threaded runtime. Analyzer `CFW0007` (error) flags them.
- Static mutable state is shared across requests in the same isolate; the docs and analyzer `CFW0014` (info) call this out.
- **Durable Object** gates: input gates close during synchronous storage operations and storage-awaiting calls; `await` of arbitrary I/O (e.g. `Fetch`) opens the input gate, so other events may interleave. A sequence of synchronous `Storage.Sql.Exec` calls with no `await` is atomic (US-DO-12). `Storage.TransactionSync` accepts only synchronous delegates.
- DO instances usually get separate isolates but **may share one** (S2: 2 of 90 activations; DEC-41); the framework keeps per-instance state in instance objects keyed by handle, never in statics, and **overlapping async managed calls are serialised per isolate by the DEC-69 lock** (DEC-69, Settled for `fetch` and DO; TR-19).

### 3.7 Isolate and DO-activation model (DEC-41)

Per [how Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/): isolates are not necessarily long-lived and may be spun down and evicted; there is no guarantee that two user requests reach the same or a different instance. Design consequences:

- Treat **every** request as potentially cold. Warm reuse is an optimisation, never an assumption.
- **Durable Objects:** plan on one isolate (hence one .NET runtime) per DO activation, but do not rely on it (S2: 2 of 90 shared; S8: 12 of 12 separate; locally everything shares one isolate). Each activation pays a cold start (≈ 240 ms of platform overhead independent of .NET) and has its own 128 MB (including linear memory).
- **Worker → DO chain:** a cold Worker calling a cold DO pays two starts; the budgets in §5.2 cover this chain.
- Static state is **not** safe per instance: **per-instance state must not live in C# statics** (DEC-41); docs and `CFW0014` say so.
- Consequently payload size, trimming, lean `OnInitAsync` and cheap Lazy init are the levers; there is no snapshot feature to lean on (DEC-43).

## 4. Repository, packages and versioning

### 4.1 Repository layout

```
/ (repo root)
├─ global.json                       # pins .NET 11 SDK feature band
├─ Directory.Build.props / .Packages.props   # central package management
├─ nuget.config
├─ src/
│  ├─ Cloudflare.Workers.Sdk/          # MSBuild SDK (Sdk/Sdk.props, Sdk.targets), tasks, host assets
│  │   ├─ Sdk/ Sdk.props Sdk.targets
│  │   ├─ build/ Cloudflare.Workers.Packaging.targets
│  │   ├─ tools/ cfw-stage.mjs cfw-scan.mjs cfw-config.mjs cfw-report.mjs cfw-stamp.mjs verify-stamp.mjs data/   # Node packaging tools (DEC-76); no C# task assembly in the POC
│  │   └─ host/ host.mjs host-entries.mjs host-imports.mjs worker.template.mjs   # hand-written ESM with // @ts-check (DEC-77); no TypeScript or esbuild build
│  ├─ Cloudflare.Workers/              # runtime library
│  ├─ Cloudflare.Workers.Generators/   # netstandard2.0 incremental generators
│  ├─ Cloudflare.Workers.Analyzers/    # netstandard2.0 analyzers + code fixes
│  ├─ Cloudflare.Workers.Testing/      # test kit (net11.0, CoreCLR only)
│  ├─ Cloudflare.Workers.Templates/    # dotnet new pack
│  ├─ (Visual Studio extension: post-POC, see 03-vs-spec.md)
│  └─ extras/
│     ├─ Cloudflare.Workers.Logging.Extensions/   # MEL adapter (POC; DEC-45)
│     └─ Cloudflare.Workers.Http.Client/          # HttpClient handler over fetch (Optional)
├─ samples/  Todo/ (model sample)  Orders/  HelloWorker/  ChatRoom/  JsInterop/  (compiled into docs)
├─ spikes/  S1/  S2/  S3/  S5/  S8/  S9/  S10/  S11/  shared/   (spike code, kept in the codebase; S4 is reserved for 03; results in specs/spike-sX-result.md; shared/lib/measure.mjs reads CPU/wall from the Workers Logs telemetry API; `spike.json.smokePath`; S3/scripts/run-all.mjs is the SDK canary; §12)
│  ├─ shared/cli/        # executable helpers (spike.mjs, cfw-scan.mjs), named cli/ and not bin/ because the root .gitignore ignores bin/
│  ├─ SX/results/        # tracked measurement evidence (probe-*, size-*, leak-*, bench-*)
│  └─ SX/out/            # build output (git-ignored)
├─ artifacts/packages/   (local folder NuGet feed for the POC; DEC-40)
├─ tests/
│  ├─ Cloudflare.Workers.Tests/ (runtime unit)    ├─ Generators.Tests/ (snapshots)
│  ├─ Analyzers.Tests/                             ├─ Sdk.IntegrationTests/
│  ├─ Interop.ContractTests/ (run in workerd)     ├─ Workerd.IntegrationTests/ (vitest + dotnet)
│  ├─ Templates.Tests/                             ├─ (VS tests: post-POC, 03)
│  ├─ Perf/ (size and startup gates)               └─ E2E/ (deploy to test account)
├─ docs/    (DocFX: quickstart/, beginner/, intermediate/, advanced/, api/, diagnostics/)
├─ eng/     (ci.mjs, test.mjs, size baselines, ledger.json; DEC-79)
└─ specs/   (this document and siblings)
```

### 4.2 Package graph

```
Cloudflare.Workers.Sdk  ──(implicit PackageReference)──►  Cloudflare.Workers
                                                            ├─► Cloudflare.Workers.Generators  (analyzer asset, build only)
                                                            └─► Cloudflare.Workers.Analyzers   (analyzer asset, build only)
Cloudflare.Workers.Testing  ──► Cloudflare.Workers (compile-time), Microsoft.Data.Sqlite (test only)
Cloudflare.Workers.Templates (no deps)           (VSIX: post-POC, see 03-vs-spec.md)
POC:      Cloudflare.Workers.Logging.Extensions ► M.E.Logging.Abstractions (only; not Logging.Console)
Optional: Cloudflare.Workers.Http.Client        ► (none beyond BCL System.Net.Http)
```

Runtime dependencies shipped in a Worker bundle: only the trimmed BCL assemblies on the allow-list in §5.4 (which includes `System.Runtime.InteropServices.JavaScript` and `System.Text.Json`) plus `Cloudflare.Workers` and the user's own assemblies. Nothing else; `ledger-check` enforces it.

### 4.3 Versioning and support policy

- SemVer 2.0. Package majors align loosely with .NET: **1.x** targets .NET 11 and `cf` 1.x; **2.x** may target .NET 12.
- All packages in the repo version together (single version number) to avoid skew; the SDK checks `Cloudflare.Workers` is the same version (error `CFW2006`).
- **Post-POC:** support: current minor + previous minor receive fixes; previews labelled `-preview.N`. Supported `cf`: 1.x, compatibility date range pinned by templates and tested in matrix (§14.12).
- Public API changes are tracked with `PublicApiAnalyzers` (`PublicAPI.Shipped.txt`).
- **POC (DEC-40):** packages are produced into a local folder feed; the `Cloudflare.Workers.*` prefix is not reserved yet (post-POC: owned by a Cloudflare identity). Licence: MIT, no CLA.

## 5. Size policy and dependency ledger

Size is a **first-class requirement** (US-SDK-03, US-SDK-04, US-SDK-08, US-GEN-04). Rationale: Workers allow 64 MiB uncompressed ([limits](https://developers.cloudflare.com/workers/platform/limits/); the budget is 50 % of it, §5.2), but startup (global scope parse+execute within 1 s; budget 500 ms), memory (128 MB per isolate including WebAssembly linear memory; budget 64 MB) and deploy validation all scale with module size, and the .NET runtime itself already consumes a large part of the budget.

### 5.1 Policy

1. **Every dependency must be in the ledger** (`eng/ledger.json`, rendered in §5.4) with a decision (Accept / Optional / Reject), est. size impact, and either an **irreplaceable benefit** or the reason for rejection. "Irreplaceable" means: cannot be reproduced in a smaller custom implementation at acceptable correctness/maintenance cost (e.g. security-sensitive parsing, platform ABI).
2. **Prefer custom, tight implementations** for small functionality (routing, logging, HTTP types, cron validation, retry policy types).
3. **No reflection, no `System.Linq.Expressions`, no `Reflection.Emit`, no runtime code generation** in shipped assemblies (also required by Workers).
4. **New or changed runtime dependency fails CI** unless the ledger is updated in the same change (`CFW2005`, US-SDK-08).
5. **Budgets are enforced** at publish (`CFW2001`) and in CI with a regression threshold of **3 %** per tracked asset (waiver file with owner and expiry).
6. Optional packages MUST state their size cost in README and docs.
7. Build-time and test-time dependencies do **not** affect the bundle and are not ledger-restricted for size, but must be modern, maintained and licence-compatible; they are listed for completeness.

### 5.2 Budgets (50 % of the documented platform limits; S1, S2 and S8 measured data)

**Budget rule (user decision, v0.11): every budget is 50 % of the documented Cloudflare limit for Workers Paid** ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/) and [`blockConcurrencyWhile`](https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile), read 2026-11-27). The earlier budgets derived from S2 (slowest-region p95 × 1.5: hello 520 / 600, Orders 735 / 915 and 665 / 835, DO 310 / 760, chain 510 / 960, startup 60 / 120 and 110 / 200) are kept below as **"S2 reference (not a gate)"**, so the latency history is not lost.

| Budget | Documented limit | Budget (50 %) | Notes |
| --- | --- | --- | --- |
| Worker startup time (`startup_time_ms`, global scope) | 1 s | **500 ms** | **One gate for JIT and AOT**; replaces the 60/120 (JIT) and 110/200 (AOT) startup gates (`CFW2002`, `CloudflareStartupBudgetMs` = 500) |
| CPU per invocation: every cold-request budget (hello, Orders JIT and AOT, DO activation, Worker → DO chain) | 30 s (Paid default) | **15 s** | Replaces the per-scenario CPU budgets; PT-COLD, PT-COLD-DO, PT-COLD-CHAIN |
| `blockConcurrencyWhile` callback (DO runtime start, DEC-74) | 30 s | **15 s** | The JS-side `ensureRuntime` runs inside it and never a managed call |
| Worker upload size, uncompressed (every size budget) | 64 MiB | **32 MiB** | Replaces hello 6.0 MiB, Orders 9.0 MiB, AOT 8.0 / 10.5 MiB (`CFW2001`, `CloudflareSizeBudgetKB` = 32768) |
| Memory per isolate (linear-memory high-water gate, PT-MEM, PT-HEAP) | 128 MB | **64 MB** | Replaces ≤ 64 MiB (hello) and ≤ 90 MiB (Orders) |
| Wall time, cron / queue consumer / DO alarm | 15 min | **7.5 min** | |
| Wall time, HTTP and DO RPC/HTTP | unlimited | **no wall budget** | Wall time is measured and reported, **not gated**; the fail thresholds above the old budgets (900 / 1,200 ms, 1,000 / 1,900 ms wall) are removed |

**Size discipline is still enforced by the dependency ledger** (MT-LEDGER, §5.4: every library must justify its size; the closure of the Orders sample is checked against the ledger), so a 32 MiB budget is a ceiling, not a target. **Plan baseline: Paid.** Every cold request measured exceeds the Free plan's 10 ms CPU limit, by 3.4× (hello minimum, 34 ms) up to ≈ 59× (589 ms, the slowest Orders cold request, IAD); Free is not viable (DEC-16). Statements about a "3 MB gzip" Free size limit are obsolete.

**Measured against the budgets.** Upload: hello 3.10 MiB (AOT 7.17), Orders 3.62 MiB (AOT 9.45), Counter AOT 10.79 MiB, against 32 MiB. Startup: p95 ≤ 35 ms (JIT) and 71 ms (AOT, max 98), Counter AOT 38 ms, against 500 ms. **CPU: the worst measured cold request is 636 ms (Worker + cold DO chain, n ≥ 30, AMS) against 15 s; even at 5× for IAD it is about 3.2 s.** Memory: see the calibration below (S8 workloads reach 55–80 MiB linear memory; PT-MEM and PT-HEAP gate the 64 MB budget).

**Targets that are not platform limits (informational, not gates):**

| Scenario | Brotli | Warm request CPU p50 |
| --- | ---: | ---: |
| Hello HTTP worker | ≤ 2.2 MiB | ≤ 5 ms |
| Orders reference | ≤ 3.2 MiB | ≤ 10 ms (first ≈ 10 requests of an isolate: ≈ 12 ms, interpreter warm-up) |

| Per-component cap | Cap |
| --- | --- |
| `host.mjs` + `host-entries.mjs` + `host-imports.mjs` + `worker.mjs` (JS, unminified) | ≤ 96 KiB (**planned ≤ 64 KiB → actual: 67.7 KiB measured at P3**, after the lending token, park cap and DO entries; tighten later) |
| `Cloudflare.Workers.dll` (trimmed, Hello) | ≤ 150 KiB |
| `Cloudflare.Workers.dll` (trimmed, Orders) | ≤ 350 KiB |
| Generated code per 10 handlers | ≤ 25 KiB |

Interpreter-versus-AOT sizes, cold CPU and startup are in §13.5.1.

**Cold first request (Lazy default; DEC-37). S2 reference (not a gate):** the former rule was **budget = slowest-region p95 × 1.5**, on Workers Logs numbers (`$workers.cpuTimeMs`, `wallTimeMs`); external TTFB is informational. IAD is the binding region for CPU (2–5× AMS). The gate is now the 15 s CPU budget above.

| Scenario | Worst-region p95 (CPU / wall) | S2 reference CPU (not a gate) | S2 reference wall (not a gate) |
| ---------- | ---------: | -------: | -------: |
| Hello HTTP worker (JIT and AOT: no difference) | 344 / 367 (IAD, one batch of 10: **provisional**) | 520 ms | 600 ms (the earlier cap; p95 × 1.5 would be 551) |
| Orders reference, JIT | 487 / 608 (IAD, pooled n = 20; AMS 296 / 328) | 735 ms | 915 ms |
| Orders reference, AOT | 442 / 554 (IAD, **one batch of n = 10: provisional**; AMS 117) | 665 ms (provisional) | 835 ms (provisional) |

Measurement (PT-COLD; CPU is gated at 15 s, wall is reported only): the E2E harness uploads a fresh Worker version (a new version runs in a new isolate), issues the first request, and reads CPU and wall time from the Workers Logs **telemetry query API** (not from in-Worker clocks), repeated ≥ 10 times in ≥ 2 regions. Events appear **10–40 s late**, so the harness polls; it checks `scriptVersion` equals the deployed version, excludes runs whose isolate was not fresh, and settles after large deploys (`--settle`). Resolution is integer milliseconds.

**Durable Object activation and Worker→DO chain (DEC-41; S2 §16; reference, not a gate).** Each DO activation runs its own .NET start (measured in AMS and IAD, JIT; AOT not measured for DOs):

| Scenario | Worst-region p95 (CPU / wall) | S2 reference CPU (not a gate) | S2 reference wall (not a gate) |
| ---------- | ---------: | -------: | -------: |
| DO activation (Counter, first RPC call, DO cold) | 201 / 506 | 310 ms | 760 ms |
| Worker → DO chain, both cold (hello Worker + Counter) | 340 / 640 | 510 ms (sum of the Worker and DO invocations) | 960 ms |

**DO wall time is the Worker invocation's wall time**, which includes ≈ 240 ms of activation overhead independent of .NET, **plus the DO invocation's own CPU and wall** (DO events are separate `jsrpc`/`fetch` events matched by `durableObjectId`; use a fresh DO name per run). The two cold starts are sequential, so the chain is the sum of its parts. Measured by PT-COLD-DO and PT-COLD-CHAIN.

**P3 measurement (Counter, AMS, n = 10 each, run `0gza4fdj`; one vantage; P3, IMP-58/IMP-59; `eng/e2e/results/p3-counter-0gza4fdj.json`).** PT-COLD-DO measures the first CPU-bearing DO event of **a single RPC**; PT-COLD-CHAIN is the Worker plus **one** cold DO.

| Measure | p95 | S2 reference (not a gate) |
| --- | ---: | ---: |
| DO CPU | 304 (max 319) | 310 |
| Chain CPU | 382 | 510 |
| DO wall | 631 | 760 |
| Chain wall | 632 | 960 |

Inside the S2 reference at p95 (the n = 10 batch). **Attributed first-use costs (interleaved A/B, IMP-58):** System.Text.Json **+12–20 ms** (`Utf8JsonWriter` +12, `Utf8JsonReader` +18, `JsonDocument` +20) and the managed SQL path **+30–40 ms**, with no platform share and no gain from typed columns. **The RPC envelope therefore avoids System.Text.Json for primitives** (an `RpcArgs` scanner; a method without parameters reads no arguments; the D1 request is built by hand). The superseded first leg (`0gz3mfuz`, two RPCs and a two-object chain) showed 423.5 and 740.7 ms CPU and is not used.

**Final PT-COLD-DO and PT-COLD-CHAIN results (n ≥ 30, AMS, one vantage; Counter, deployed; worklog "Final deployed verification on `0175fd6`", runs `0gzsgdfu` and `0gztygix`).** The P3 figure (DO CPU p95 304, n = 10) did not hold with the larger n.

| Measure | n | p50 | p95 | max | S2 reference (not a gate) | Over the S2 reference |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| DO CPU | 34 | 209 | 392.5 | 497 | 310 | **8 of 34** |
| DO wall | 34 | 565.5 | 832.4 | 960 | 760 | **4 of 34** |
| Chain CPU | 36 | 337 | 550.5 | 636 | 510 | **3 of 36** |
| Chain wall | 36 | 589 | 811.8 | 894 | 960 | 0 of 36 |

**Against the S2 reference the SQL-backed Counter is over on DO CPU, DO wall and chain CPU (a latency note, TR-26); against the 15 s CPU budget every run is met (worst 636 ms).** Wall time is not gated. Decision data (a minimal DO, a no-storage Counter and an AOT Counter) is in the table below.

**Decision data (IMP-76; n ≥ 30 per row, AMS, one vantage, a fresh version per run; measurement only).**

| Variant | CPU p95 | Wall p95 | S2 reference CPU / wall (not a gate) | vs the S2 reference |
| --- | ---: | ---: | --- | --- |
| Minimal product DO (DO) | 213 | 655 | 310 / 760 | within |
| Counter JIT, DO | 392.8 | 810 (shared `/do-first` Worker wall) | 310 / 760 | **over** (10 of 32 over CPU; 5 over wall) |
| Counter JIT, chain | 484.5 | **811.75** (the PT-COLD-CHAIN route, `0gztygix`, n = 36; the perf series' 810 is the shared `/do-first` Worker wall, not a chain wall; IMP-76 correction) | 510 / 960 | within in this batch (1 run over CPU) |
| Counter, no storage in its first event (test build) | 271 | 640 | 310 / 760 | within |
| Counter AOT, DO | 297.8 | 846 | 310 / 760 | CPU within, **wall over** (4 over) |
| Counter AOT, chain | 406.7 | 855 | 510 / 960 | within |

**Correction (IMP-76):** the perf runs use `/do-first`, one request whose Worker wall covers the cold Worker and its one cold DO, so the "DO" and "chain" wall cells of the minimal-DO, Counter JIT and no-storage rows are **one shared Worker-wall series**, not two measurements. The real chain wall is the PT-COLD-CHAIN route: Counter JIT p50 589 / **p95 811.75** / max 894 ms (`0gztygix`, n = 36; the DO route `0gzsgdfu` gave p95 832.4, n = 34); the AOT rows (`0gzxw5hm`: DO wall p95 846.2, chain wall p95 855.3) came from the real routes and stand. HTTP and DO wall time are not gated (DEC-37).

**Conclusions:** the **first use of storage (managed SQL/KV) costs about 120 ms CPU at p95** (about 86 ms at p50) of the first event; **AOT fixes the CPU but not the DO wall**; **the Counter AOT upload is 10.79 MiB (11,048 KiB)**, far inside the 32 MiB budget (the former 10.5 MiB AOT budget is gone); **AOT startup is 38 ms** (gate 500 ms: pass). **Caveat: only cells measured in the same hour are comparable** (the platform varies over the day), so the JIT Counter chain figure of 484.5 here against 550.5 in the earlier batch must not be read as an improvement.

**Startup gate (final).** `startup_time_ms` under Lazy no longer includes .NET init. Measured p95 is ≤ 35 ms (JIT hello and Orders, max 40) and 71 ms (AOT, max 98), so **the gate is 500 ms (50 % of the documented 1 s) for both modes**; the S2-derived 60 / 120 (JIT) and 110 / 200 (AOT) are reference data, not gates. Source: DEC-34.

**Memory calibration (S8; [spike-s8-result.md](spike-s8-result.md) §5, §9).** The budgets are **per-isolate linear WebAssembly memory**, which grows in 20 % steps (32, 38.4, 46.1, 55.4, 66.5, 79.8, 95.8, 115, 138, 165.6 MiB …) and never shrinks; V8 heap and code come on top and are not visible. Linear memory is **1.4–3.3× the live managed heap** (total ratio at 20–60 MB live: small objects 2.5–2.7×, D1-like rows 2.3–3.3×, parsed JSON 2.1–2.7×, byte arrays 1.4–2.1×; marginal slope 1.0–2.5), and it follows allocation churn, not only live data (S9: 60 × 1 MiB operations peak at 55–80 MiB with a ≤ 11 MB live heap). **The budget is 64 MB (50 % of 128 MB).** Hello fits (32 MiB at start, 38.4 after a few operations). S8's mixed workload with about 20 MB live managed data under 1 MiB step churn reached 79.8 MiB with `nursery-size=2m`, so **a workload with that much live data exceeds the 64 MB budget**; PT-MEM and PT-HEAP measure the actual samples against it. At S8's steady total ratios (2.5–3.3× live) 64 MiB of linear memory corresponds to roughly 20–25 MB of live managed data, and less under 1 MiB step churn (an estimate, to be confirmed by PT-MEM); 30 MB live reached 95.8 MiB and 40 MB live passed 128 MiB in S8. `CloudflareMaxBodyBytes` (1 MiB for Workflow step outputs) is sufficient for transient cost (a 1 MiB JSON operation allocates 1.7–20 MB, absorbed by the nursery) but does not bound retained growth. The platform's own enforcement of 128 MiB was not observed (DEC-67); **the budget is 64 MB** (50 % of the documented limit).

**Throughput limitation (S10; DEC-69, DEC-70).** There is **no concurrency budget within an isolate**: async managed work is serialised per isolate by the call lock. Per-isolate async throughput ≈ 1 / call latency (≈ 18–21 req/s for a 50 ms call; ≈ 2 req/s at 500 ms); the last of K overlapping requests waits ≈ K × call time; DO async throughput is ≈ 13× lower than without the lock; sync calls are unaffected. **Design and plan implication: scale relies on more isolates (the platform fans stateless requests out and usually gives each DO name its own isolate; DEC-41: S2 saw 2 of 90 share one), not on concurrency within one isolate.** Budgets for warm request CPU p50 are unchanged; the lock-wait time is wall time, not CPU.

**Measured sizes (S1, Release, trimmed, Lazy, `.bin`, `InvariantGlobalization=true`, Mono; [spike-s1-result.md](spike-s1-result.md) §4f, §5).**

The hello worker is **3.17 MB raw / 1.14 MB gzip** against the 32 MiB budget (and the informational 2.2 MiB Brotli target); the Orders reference measured 3.62 MiB (S2 §13). The Orders reference and the per-component caps (`Cloudflare.Workers.dll`, generated code) have no separate per-file measurement.

**Measurement methodology (S1, DEC-34/DEC-37).** `PT-COLD`, `PT-COLD-DO`, `PT-COLD-CHAIN` and `PT-START` use **platform-reported CPU and wall time (Workers Logs telemetry query API), the version-reported Startup Time, and external wall time** (through Access). **In-Worker clocks are never used**: deployed `performance.now()`/`Date.now()` do not advance during CPU work and read 0 at module scope.

Hello, per file in the Worker folder (final tree):

| Component | Raw (B) | gzip (B) |
| --- | ---: | ---: |
| `dotnet.native.wasm` (relinked) | 1,566,158 | 584,900 |
| `System.Private.CoreLib` | 1,108,480 | 425,939 |
| `dotnet.runtime.js` (patched) | 197,616 | 56,828 |
| `dotnet.native.js` | 187,873 | 46,715 |
| `dotnet.js` (loader, patched) | 36,331 | 11,448 |
| `System.Runtime.InteropServices.JavaScript` | 38,400 | 17,226 |
| `HelloWorker` (app incl. interop and leak test code) | 20,480 | 8,604 |
| `System.Console` | 14,336 | 6,778 |
| **Upload (`cf deploy`, KiB)** | **3,170 KiB** | **1,137 KiB** |

Headline: native wasm 1.57 MB, CoreLib 1.11 MB, runtime JS (loader + runtime + glue) ≈ 0.42 MB (the three files sum to 421,820 B). Four assemblies ship; trimming removes the facades. Brotli total 0.95 MB (first-build matrix).

Deltas over hello, each measured by adding one API family (`size-matrix.mjs`, assemblies pulled in noted):

| Addition | Δ raw | Δ gzip | Pulls in |
| --- | ---: | ---: | --- |
| `HttpStatusCode` | +8.3 KiB | +3.3 KiB | `System.Net.Primitives` 7,680 B |
| `Uri` parsing | +117 KB | +43.5 KB | `System.Private.Uri` 60,416 B; CoreLib +56 KB |
| `System.Text.Json` source-gen, one record | +409 KB | +136 KB | `System.Text.Json` 130,560 B; `Encodings.Web` 29,696 B; `System.Memory` 11,776 B; `System.IO.Pipelines` 6,144 B; CoreLib +221 KB; app +8.7 KB |
| `System.Collections` types (Stack, Queue, SortedSet, LinkedList) | +15 KB | +7.0 KB | `System.Collections` 14,336 B (`Dictionary`/`HashSet`/`List` are in CoreLib: free) |
| `System.Linq` (Where/Select/Sum/GroupBy/OrderBy) | +65 KB | +21.6 KB | `System.Linq` 31,744 B; CoreLib +31.7 KB |
| ICU (`InvariantGlobalization=false`, prebuilt runtime) | +2.3 MB (+2287 KiB) | +0.88 MB (+883 KiB) | native wasm +1.59 MB, CoreLib +0.12 MB, ICU data +0.62 MB |
| dropping `System.Console` | −27 KB | −12 KB | needs an entry point that does not use `System.Console` (§9.5) |

The trimmer keeps more of CoreLib as APIs are added, so an assembly's own size understates its cost. Webcil is size-neutral (§DEC-17). The numbers come from one build on one machine and are single measurements; the per-component caps (`Cloudflare.Workers.dll`, generated code) are **not yet measured**.


Regression rules: PR CI compares `size-report.json` with `eng/size-baseline.json`; > 3 % growth in any tracked asset fails; improvements automatically lower the baseline on main.

### 5.3 Size levers (SDK defaults, see §9.1)

| Lever | Default | Effect | Notes |
| ------- | --------- | -------- | ------- |
| `PublishTrimmed=true`, `TrimMode=full` | on | Large | Requires trim-safe code; source generators everywhere. |
| `InvariantGlobalization=true`, `InvariantTimezone=true`, no ICU data | on | **measured: −2.3 MB raw / −0.88 MB gzip vs the ICU (prebuilt) path** | Culture-sensitive APIs use invariant behaviour; documented. **Forces a native relink, so the `wasm-tools` workload is a template prerequisite (DEC-48).** `HybridGlobalization` had no effect on size in 11.0.0 and culture behaviour under ICU/Hybrid was not exercised. |
| `UseSystemResourceKeys=true` | on | not measured separately (the 3.10 MiB hello build ships with it on) | Exception messages become resource keys; Cloudflare.Workers messages are self-contained. Overridable. |
| `EventSourceSupport=false`, `DebuggerSupport=false`, `MetadataUpdaterSupport=false`, `NullabilityInfoContextSupport=false`, `EnableUnsafeBinaryFormatterSerialization=false` | on | not measured separately (all on in the measured S1/S2 builds) | Feature switches; an individual measurement is optional work (the S1 size matrix did not include them). |
| `StackTraceSupport` (verify existence) | on in Debug, off in Release if supported | not measured | Not adopted in the POC; method names stay in logs. |
| `WasmEnableSIMD` | default (on) | tiny | Workerd's V8 supports SIMD (verify). |
| `RunAOTCompilation` | **off** (opt-in `CloudflareAot`, DEC-66) | **+4.07 MiB (hello) / +5.8 MiB (Orders) upload**, ≈ 2× when on (Orders AOT 9.45 MiB) | `WasmStripILAfterAOT=true` recovers part; needs `wasm-tools`. Cuts Orders cold CPU p95 by 9 to 18 % in IAD (pooled against first interpreter batch; AOT is one batch of 10) and JSON work 6–19× (S2, S9); startup +25 ms. |
| `WasmEnableThreads` | **off** | | |
| `WasmBuildNative` relink | **on** (implied by `InvariantGlobalization=true`) | needs `wasm-tools` workload (documented prerequisite; `CFW2003` if missing) | The relink took 8.7–11.8 s per publish when warm (~24 s the first time on the S1 machine). Only the ICU path (`InvariantGlobalization=false`, `WasmBuildNative=false`) uses the prebuilt runtime, at +2.3 MB raw. Heap link flags (`EmccInitialHeapSize`, `EmccMaximumHeapSize`) are effective because the build relinks; values are S8's (DEC-48). |
| `BlazorWebAssemblyJiterpreter=false` | on | slight shrink | Required for Workers (DEC-04). |
| Brotli precompression | n/a | Cloudflare compresses internally; no benefit to upload | Reported only. |

### 5.4 Dependency ledger

Decisions: **Accept** (shipped, mandatory) · **Optional** (separate package, opt-in, cost documented) · **Reject** (not shipped) · **Test/Build-only** (never in bundle).

#### Runtime (affect the bundle)

| Candidate | Decision | Est. size impact | Irreplaceable benefit, or reason for rejection |
| ----------- | ---------- | ------------------ | ----------------------------------------------- |
| .NET BCL assemblies | Accept (allow-list only) | see allow-list below | The runtime itself; only the listed assemblies, trimmed to what is used. |
| `System.Runtime.InteropServices.JavaScript` | Accept | **38 KB raw / 17 KB gzip (S1 measured)** | Only supported .NET↔JS ABI; source-generated, trim-safe. Required. |
| `System.Text.Json` (source-gen + `Utf8JsonReader/Writer`) | Accept | **+599 KB raw / +208 KB gzip over hello with three root types including `JsonElement` (S9; S1's one-record floor was +409 / +136 KB; pulls `Encodings.Web`, `System.Memory`, `System.IO.Pipelines`).** `Utf8JsonReader/Writer` alone: +192 KB / +70 KB. A custom reader/writer would be +35 KB / +14 KB (post-POC candidate, DEC-11 (d): needs a conformance suite, fuzzing, strict number validation and a depth limit first; it saves ≈ 157 KB raw only when an app does not otherwise need STJ) | Users need JSON; correctness and security (RFC 8259 parsing, escaping, number handling); source-gen is reflection-free and trims to used types. **Measured (S9, [spike-s9-result.md](spike-s9-result.md) §5, §9): no memory blocker (one 1 MiB operation peaks at 14–20 MB managed over a 4 MB base); the cost is CPU** (interpreter ≈ 2.6 MB/s deserialise, ≈ 0.41 s per MiB on a deployed isolate; AOT is 6–19× faster). Core internals use `Utf8JsonReader/Writer` for frames and avoid the serializer on hot paths; large payloads are parsed in JS (DEC-11, DEC-13). |
| `Cloudflare.Workers` (own) | Accept | ≤ 150–350 KiB | The product. Custom routing, logging, HTTP types, retry types. |
| `Microsoft.Extensions.DependencyInjection(.Abstractions)` | Reject for core and generated code; **`DependencyInjection.Abstractions` accepted only transitively inside the optional MEL adapter** (DEC-51) | Reject: est. 100–200 KiB + `Linq.Expressions`/reflection. Abstractions inside the adapter: est. ~20–30 KiB (interfaces only) | Runtime container relies on reflection and expression compilation; source-generated wiring (DEC-09) covers what handlers need at no runtime cost. `Microsoft.Extensions.Logging.Abstractions` itself depends on `DependencyInjection.Abstractions`, so the adapter's closure contains it; it never reaches the default bundle. |
| `Microsoft.Extensions.Hosting` / `Generic Host` | Reject | est. 300+ KiB | Pulls DI, Options, Configuration, Logging, lifetime; the Worker has no host lifecycle. |
| `Microsoft.Extensions.Logging.Abstractions` | Optional (adapter package, **in the POC**, DEC-45) | est. 40–60 KiB (plus ~20–30 KiB for the transitive `DependencyInjection.Abstractions`) | Benefit: libraries logging through `ILogger` just work. Core uses its own `ILogger`-shaped API (≈5 KiB); the adapter forwards MEL entries to our logger. Provider modelled on MEL's `ConsoleLogger` (JSON formatter like `JsonConsoleFormatter`; simple formatter for local dev), implemented over Abstractions only. **Adapter-only allow-list exception (DEC-51):** `Microsoft.Extensions.Logging.Abstractions` and its transitive `Microsoft.Extensions.DependencyInjection.Abstractions` (interfaces only) are permitted solely in the adapter's closure. |
| `Microsoft.Extensions.Logging.Console` | Reject | est. 150+ KiB plus Options, Configuration, DI | Pulls Options/Configuration/DI (all Rejected); the adapter reimplements just the JSON and simple formatters it needs. |
| `Microsoft.Extensions.Configuration`, `Options` | Reject | est. 100+ KiB | `Env` already exposes typed vars/secrets; binding by reflection is incompatible with trimming. |
| `System.Net.Http` / `HttpClient` | Reject from core; Optional `Cloudflare.Workers.Http.Client` | est. 300–600 KiB (**measure**) | Handlers and sockets are unusable in the browser runtime anyway; we provide `Fetch` (≈10 KiB). Optional handler lets third-party SDKs that need `HttpClient` work, with the size cost stated. |
| ASP.NET Core (Kestrel, Routing, MVC, Minimal APIs) | Reject | MiB-class | Not a Workers model; huge. Own router replaces routing. |
| EF Core (any provider) | Reject (user instruction) | MiB-class | Reflection, expression trees, provider model. D1 via SQL + generated mappers. |
| Dapper / Dapper.AOT | Reject | Dapper: reflection; Dapper.AOT: needs `DbConnection` stack | Needs `System.Data.Common` (est. 150 KiB). Our D1 mappers are generated directly against our own result type. |
| `System.Data.Common` (ADO.NET) | Reject | est. 150 KiB | D1 is not an ADO.NET data source; no benefit. |
| `Microsoft.Data.Sqlite` | Reject at runtime; **Accept in `Cloudflare.Workers.Testing` only** | n/a (test-only) | Native SQLite is irrelevant in Workers (D1/DO SQLite are platform APIs); in tests it gives real SQLite behaviour for the D1/DO fakes. |
| Polly / `Microsoft.Extensions.Resilience` | Reject | est. 150+ KiB | Workflow step retries are platform-native (`retries` config); other retries are a ten-line helper. |
| Cronos / NCrontab | Reject at runtime | est. 30–60 KiB | Cron is executed by Cloudflare; validation (5-field) lives in the analyzer at build time. |
| Routing libraries (ASP.NET `RouteTemplate`, Nancy etc.) | Reject | 100+ KiB, reflection | Generated router: switch on method + segment compare; zero allocation matching. |
| Newtonsoft.Json | Reject | ~700 KiB | Reflection-based; STJ source-gen is smaller and trim-safe. |
| MessagePack / protobuf libraries | Reject (revisit on profiling) | 100–300 KiB | JSON is mandatory for platform APIs; no measured need. |
| `System.Linq.Expressions`, `System.Reflection.Emit` | Reject (incompatible) | n/a | Runtime codegen forbidden; interpreter bloats. |
| `System.Text.RegularExpressions` | Reject | est. 250–400 KiB (regex engine, interpreter) | Route constraints (`int`, `guid`, `alpha`, `minlength(n)`…) use hand-written checks emitted by the generator; no regex anywhere in core. |
| ICU data (`icudt*`) | Reject | 0.14–1.5 MiB | `InvariantGlobalization`. Users needing localisation do formatting in JS or opt in with documented cost. |
| `System.Threading.Channels`, Dataflow | Reject (BCL parts allowed if used and trimmed) | small | Single-threaded; not needed by core. |
| `TimeProvider` (BCL) | Accept | ~0 (in BCL) | Testability for time-dependent code without a new dependency. |
| OpenAPI generators (NSwag, Microsoft.OpenApi) | Reject at runtime; Could at build time | n/a | Build-time only (US-GEN-05). |
| Source-generator helper packages (e.g. `PolySharp`, `Scriban`) | Reject for the runtime; generators use plain `StringBuilder`/raw strings | n/a | Keeps generator dependency-free and deterministic. |

#### BCL allow-list (runtime assemblies permitted in a Worker bundle)

`ledger-check` (§5.5) validates the trimmed assembly closure of the Orders sample against this list; any other assembly fails with `CFW2005`. Sizes are **S1-measured** unless marked est. (trimmed, raw; [spike-s1-result.md](spike-s1-result.md) §4f); the Orders closure is measured when the Orders sample exists.

| Assembly | Size (S1 measured) | Purpose / note |
| ---------- | ----------: | ---------------- |
| `System.Private.CoreLib` | 1.11 MB (hello; grows as APIs are used) | Runtime core: strings, collections, tasks, spans, `TimeProvider`. |
| `System.Runtime` (type-forward facade) | removed by trimming (S1) | Not shipped in the trimmed closure; no ledger entry needed unless it reappears. |
| `System.Collections` | 14 KB (+15 KB total) | `Stack<T>`, `Queue<T>`, `SortedSet<T>`, `LinkedList<T>`; `Dictionary`/`HashSet`/`List` live in CoreLib (free). |
| `System.Linq` | 31.7 KB (+65 KB total with CoreLib) | **Allowed but discouraged**: user code may use LINQ; core and generated code do not (hot paths, size). |
| `System.Memory` | 11.8 KB | Pulled by `System.Text.Json` (S1); spans/`Memory<T>`/`ArrayPool` facade. |
| `System.Text.Json` | 130.6 KB (+409 KB total with its closure) | JSON (see ledger row above). |
| `System.Text.Encodings.Web` | 29.7 KB | **Observed in STJ's closure** (S1); not avoidable at source-gen level without changing the serializer (S9). |
| `System.IO.Pipelines` | 6.1 KB | **Observed in STJ's closure** (S1). (`System.Collections.Immutable` was **not** pulled and is removed from the list.) |
| `System.Net.Primitives` | 7.7 KB (`HttpStatusCode` +8.3 KiB total) | `HttpStatusCode`, `Cookie` helpers (DEC-33, settled). |
| `System.Private.Uri` | 60.4 KB (+117 KB total with CoreLib) | `Uri` for `WorkerRequest.Url` (URL parsing correctness; custom parser rejected as security-sensitive). |
| `System.Runtime.InteropServices.JavaScript` | 38.4 KB | JS interop ABI (required). |
| `Cloudflare.Workers` | ≤ 150–350 KiB (est.; not yet built) | Own runtime library. |

Everything else (`System.Net.Http`, `System.Data.Common`, `System.Linq.Expressions`, `System.Text.RegularExpressions`, `System.Diagnostics.*` beyond CoreLib, `System.Threading.*` beyond CoreLib…) is **not allowed**; the trimmer root descriptors do not preserve them. **`System.Console` is not allowed in the closure**: it ships only when referenced (14 KB raw, 27 KB with CoreLib), so the template `Program.cs` and the logging bridge must not use it (the logger writes through a JSImport to JS `console.*`, §7.7). If trimming the closure shows other transitive assemblies (e.g. `System.Collections.Concurrent`), each needs a ledger row before merge.

#### Build-time, test-time and tooling (not in the bundle; modern versions preferred)

| Dependency | Use | Decision |
| ----------- | ----- | ---------- |
| `Microsoft.CodeAnalysis.CSharp` (Roslyn, SDK-matched, `netstandard2.0` generators) | Generators, analyzers | Accept (build-time) |
| `Microsoft.Build.Utilities.Core`, `Microsoft.Build.Framework` | MSBuild tasks | **Not used in the POC** (packaging tools are Node `.mjs`, DEC-76); kept for a post-POC task assembly |
| xUnit v3 + Microsoft.Testing.Platform | Unit tests | Accept (test) |
| Verify (+ `Verify.SourceGenerators`) | Snapshot tests | Accept (test) |
| `Microsoft.CodeAnalysis.Testing` (`Microsoft.CodeAnalysis.CSharp.Analyzer/CodeFix.Testing`) | Analyzer/fix tests | Accept (test) |
| `Microsoft.TemplateEngine.Authoring.TemplateVerifier` | Template tests | Accept (test) |
| `Microsoft.Data.Sqlite` | D1/DO fakes | Accept (test) |
| Vitest + `@cloudflare/vitest-plugin` (v1; the former `@cloudflare/vitest-pool-workers`, renamed 2026-08-19, old package at 0.13.x) | In-workerd tests | Accept (test) |
| VisualStudio SDK / Extensibility SDK, `VSSDK.TestFramework` | VSIX build/test | *Moved to 03-vs-spec.md §6.4 (post-POC)* |
| DocFX | Docs | Accept (docs) |
| BenchmarkDotNet | Desktop micro-benchmarks | Accept (perf) |
| *(no esbuild or TypeScript build: the host is hand-written ESM `.mjs`, DEC-77; `tsc --noEmit` is an optional CI type check)* | — | — |
| CycloneDX .NET tool | SBOM | Accept (release) |
| `Microsoft.CodeAnalysis.PublicApiAnalyzers`, `Meziantou.Analyzer` or similar | Code quality | Accept (build) |

### 5.5 Ledger process

- `eng/ledger.json` lists each runtime dependency by package ID + version range, decision, owner, last-reviewed date, `sizeKiB` (measured), `benefit`.
- CI job `ledger-check` resolves the dependency closure of the **Orders** sample publish **and, separately, the closure of an adapter fixture (Orders + `Cloudflare.Workers.Logging.Extensions`)**, which is checked against the same list plus the adapter-only exception (DEC-51) (via `project.assets.json` and the trimmed assembly list) and fails on any assembly that is neither a ledger row nor on the BCL allow-list (§5.4). The measured trimmed closure is recorded in S1 and refreshed every release.
- Review cadence: every minor release; each Accept entry re-justified against a fresh size measurement; any entry whose benefit can now be met by custom code under 25 % of its size is flagged.
- The per-assembly breakdown (US-SDK-05) is published in the docs "Size optimisation" guide.

---

## 6. Runtime and interop design

Requirements: US-RT-01…RT-06, US-HTTP-03/07/08, US-D1-05.

### 6.1 Host shim and loader (DEC-03, DEC-64, DEC-65, US-RT-01, US-RT-02)

**S1 result ([spike-s1-result.md](spike-s1-result.md) §3, §4, §9):** the stock loader **cannot be driven unmodified**, but a small, **assertion-guarded publish-time patch set** is enough. Deploy was accepted with no codegen error and no 10021. No relink for `DYNAMIC_EXECUTION` and no user-supplied `instantiateWasm` are needed.

Observed loader facts (`dotnet/runtime` 11.0.0 pack): the loader's feature probe compiles a tiny module from bytes; its native-wasm step uses `compileStreaming` / `new WebAssembly.Module(bytes)` / `WebAssembly.compile`; the SDK's bundler-friendly `dotnet.js` imports `.wasm`/`.dll` and passes them as URLs (`fetch`), so it does not work in workerd as emitted — the **publish-root `dotnet.js` plus our own generated import list** does; the runtime's own `instantiateWasm` hook instantiates the precompiled module via `WebAssembly.instantiate(module, imports)` once P2 is applied; `.withExitOnUnhandledError` does not exist in this loader's builder API; Workers present as shell (`ENVIRONMENT_IS_SHELL`) unless Node compat is on.

Design. The packaging tool (§9.1, DEC-76) generates `boot.generated.mjs` (import list plus boot config, from the SDK-generated bundler-friendly `dotnet.js`; fingerprinted file names are resolved there), `build-info.generated.mjs` and `worker.mjs`, and applies the patch set. **`host.mjs` is hand-written ESM with `// @ts-check` (DEC-77), shipped in the SDK package and copied unmodified.** **Host files (DEC-75, DEC-77), all shipped in the SDK package under `host/` and copied unmodified:** **`host.mjs`** (runtime start, lock, linger, scheduler fallback, recycle, `run()`); **`host-entries.mjs`** (exports `fetch`, `scheduled`, `queue`, `createObject`, `doFetch`, `doRpc`, `doAlarm`, `doWebSocket*`, `workflowRun`, used by `worker.mjs`; request/response frame marshalling and the handle table); **`host-imports.mjs`** (the `cfw` JSImport implementations: fetch, d1, kv, r2, queue, do, wf, log, and the result store behind `TakeBytes`/`TakeI32`/`TakeF64`/`TakeStr`/`TakeSchema`). **`worker.mjs` is generated** from the SDK template `host/worker.template.mjs` with the named placeholders `/*@cfw:imports*/`, `/*@cfw:do-classes*/`, `/*@cfw:workflow-classes*/` and `/*@cfw:default-export*/`. **Size cap:** host + entries + imports + worker, **unminified** (Wrangler does not minify by default), **≤ 96 KiB** (planned ≤ 64 KiB → actual 67.7 KiB measured at P3), and the cap is tightened later (§5.2). The contract below is `spikes/S10/worker/host.mjs` reduced to the shipped surface (DEC-75):

```js
// host.mjs (hand-written; shipped surface only)
import { dotnet } from "./dotnet/dotnet.js";             // publish-root loader, patched (table below)
import bootConfig from "./dotnet/boot.generated.mjs";    // imports every asset: dotnet.native.wasm → WebAssembly.Module (CompiledWasm rule),
                                                         // dotnet/managed/*.bin → ArrayBuffer (Data rule); `resolvedUrl: X` became
                                                         // `buffer: X, resolvedUrl: "bundle://X"` (B1)
import buildInfo from "./build-info.generated.mjs";      // build stamp (checked at deploy, DEC-69)

let runtimePromise;                                      // memoised in module scope (Lazy, DEC-15); no Math.random()/Date.now() at module scope
export function ensureRuntime() {
  return (runtimePromise ??= start().catch((e) => { runtimePromise = undefined; throw e; }));   // retry on the next request
}
async function start() {
  installSchedulerHooks();                                           // DEC-69: wraps Module.safeSetTimeout (exact-refusal catch, keepalive balance) before create() resolves
  const api = await dotnet
    .withConfig(bootConfig)
    .withEnvironmentVariable("MONO_GC_PARAMS", "nursery-size=2m")    // from CloudflareGcNurseryMB (DEC-67); validated whitelist
    .create();                                                       // runtime's own instantiate path; no user instantiateWasm
  api.setModuleImports("cfw", hostImports);                           // JSImport surface (DEC-71: Task<int> result ids, TakeBytes/TakeI32/…)
  const exports = await api.getAssemblyExports("Cloudflare.Workers"); // the library assembly holds Entry (DEC-71)
  await api.runMain();                                                // once: loads the user assembly, [ModuleInitializer] registers the dispatcher, Program.cs runs
  return { api, exports };
}

// Every managed call goes through run(): lock (async calls), linger until Mono is idle, scheduler fallback, timeouts, recycle.
// `ctxLike` is the ExecutionContext (Worker) or DurableObjectState (DO); `isAsync` is decided by the generator from the handler return type.
export async function run({ kind, ctxLike, isAsync, call, signal }) { /* S10 host.mjs run() (line 751): ensureRuntime → lock → call(exports) → linger → release */ }
```

```js
// worker.mjs (generated): one thin entry per kind; no logic beyond marshalling
export default {
  fetch: (request, env, ctx) => host.fetch(request, env, ctx),
  scheduled: (event, env, ctx) => host.scheduled(event, env, ctx),
  queue: (batch, env, ctx) => host.queue(batch, env, ctx),
};
export class Counter extends DurableObject { /* generated forwarding methods, §3.3 */ }
```

**Per-entry-kind contract (DEC-75).** *Sync/async* is decided by the generator from the handler's return type; a sync call bypasses the lock and the linger. *Lock* is the DEC-69 per-isolate FIFO lock; *linger* is the idle-aware linger that replaces the one-macrotask pump (DEC-65); *pump* is therefore folded into the linger for every kind that lingers.

| Entry kind | Sync / async | Lock | Linger | Pump | Cancellation source | Failure mapping |
| --- | --- | --- | --- | --- | --- | --- |
| Worker `fetch` | `Route` returns the async bit before the call; sync → `HandleFetch` (no lock), async → `HandleFetchAsync` (lock); 404/405 take the sync path | async only | async only | folded into linger | invocation end (guaranteed); `request.signal` is **not delivered under `cf dev`** (IMP-50) and never fired in S10 **(verify deployed)** | managed exception → 500 `application/problem+json`; lock/suspect → 503 (below) |
| Worker `scheduled` | **sync or async by the handler return type, as for HTTP** (a `void` handler runs through `HandleScheduled` **without the lock and linger**; P2, decisions-log IMP-52) | **async only** | async only (required when async; locally proven) | folded | invocation end | exception logged and rethrown (platform retry policy) |
| Worker `queue` (**handler matched by the declared queue name:** the host maps `batch.queue`, the deployed name, to the declared name with the `CFW_QUEUES` map and passes the declared name to managed code; DX round) | **sync or async by the handler return type** (a sync handler runs through `HandleQueue` **without the lock and linger**; IMP-52) | **async only** | async only (required when async, deployed) | folded | invocation end | exception rethrown: the unacknowledged messages are retried; an explicit `Ack()` survives a later exception; an undecodable message is isolated (§7.2) |
| DO `fetch` | async | yes (all DOs, DEC-69) | yes (kept: every lock measurement ran with it) | folded | invocation end | as Worker `fetch` |
| DO RPC | sync or async | async only | async only | folded | invocation end | exception → thrown `Error`; lock/suspect → `Error` whose message starts **`CFW:<reason>:`**; the generated stub re-maps it to `DurableObjectException` carrying the reason |
| DO `alarm()` | async | yes | yes | folded | invocation end | exception rethrown: the platform retries the alarm |
| DO WebSocket message/close/error | async | yes | yes | folded | invocation end | exception logged; socket left to the platform |
| Workflow `run` | async | yes; **while parked on a `step.*` platform call the run RELEASES the lock only when quiescent** (no pending Mono entries, no outstanding non-step host imports, after one bounded wait of about 100 ms), **otherwise it keeps the lock and lends it to its own `RunCallback`s**; resume re-acquires at the **head of the FIFO with no timeout**; suspect, dead or recycled while parked → managed code is never resumed and `run()` rejects with a retryable error (platform replay); no polling while parked; **parked time is excluded from the hold timer and Workflow parks are uncapped** (DEC-73) | needed only under `cf dev` | not needed deployed (S5) | invocation end | `NonRetryableException` → `NonRetryableError`; others rethrown as `Error(name, message)` (`CFW:wf:<ErrorName>:` crossing) |
| Workflow step callback (`RunCallback`) | async | an ordinary lock-taking call, or runs under the run's kept ticket (DEC-73); runs `lingerUntilIdle()` before it returns | — | — | step timeout | frame `ok` / `err` / `nonretryable` (§6.2) |

**Sync-trigger rule (P2, decisions-log IMP-52; planned → actual):** the generator decides sync or async **per handler from its return type** for every trigger kind, not only HTTP. A sync cron or queue handler (`void`) runs through `HandleScheduled`/`HandleQueue` **without the lock and without the linger** (nothing is awaited, so the lock protects nothing and the linger has nothing to wait for); **only async handlers take the lock**. A project with middleware makes every handler async (IMP-37).

**503 response (DEC-75).** A lock timeout or a suspect runtime answers **503** with headers `X-CFW-Reason: lock-timeout | runtime-suspect | lock-reentry`, `Retry-After: 1`, `Content-Type: application/problem+json` and a small body `{"type":"about:blank","title":"Service Unavailable","status":503,"detail":"…","cfwReason":"lock-timeout"}`. A DO RPC cannot carry headers, so the same reason crosses as `CFW:<reason>: <detail>` message text.

**Shipped and not shipped (DEC-75).** Shipped: `mutexfifo` (FIFO tickets), the holder heartbeat, the live-holder-safe orphan rule, the scheduler fallback, the idle-aware linger, the suspect recycle (DEC-68) and the build stamp. **Not shipped:** the S10 test hooks (`hostConfig.sim*`, zombie, the `mode` switch, trace); the test build may include a **guarded test-hook module**. **Dispatcher registration:** the generator emits a `[ModuleInitializer]` in the user assembly that calls `Entry.Register(dispatcher)`; `WorkerApplication.Run()` returns immediately and only validates the registration. **Global scope:** the host creates its isolate id lazily and calls neither `Math.random()` nor `Date.now()` at module scope (the S10 host did, and deployed; evidence only).

Rules:

1. **No runtime compilation.** `cfw-scan` rejects `eval`, `new Function`, `WebAssembly.compile`, `WebAssembly.instantiate(<bytes>)`, `compileStreaming`, `new WebAssembly.Module(<bytes>)` and non-literal `import()` in the output folder and on the Wrangler bundle (US-RT-01); a scan rule **`node-builtin-import`** also rejects a literal `import("process"|"fs"|"url"|"module"|"node:*")` when Node compat is off (reported as `CFW2004`; S11 found two such calls in the .NET 10 `dotnet.runtime.js` that no count or scan rule covered and only Wrangler's bundler rejected). It is strict: every allow-list entry is **pinned by match count and keyed by the tested runtime version** (the same key as the patch counts; the scan reports which version it assumed; a changed count fails with `allow-list-count`; S11 §8: `contains` is source text and counts are per file, so both change with the minifier shape), comments are stripped by a tokenizer (strings, template literals, regex literals), and a tokenizer that loses sync yields a `scan-error`. S1: the unpatched four JS files have 20 findings; after P1–P6 there are 0 unreviewed findings and 11 reviewed-and-accepted sites (9 in loader/runtime/glue, all unreachable in Release, plus 2 audit-only), and the same count on the Wrangler bundle. The glue's `convertJsFunctionToWasm` (`addFunction` fallback) is unreached by S1 and **must be re-checked wherever `addFunction` can be hit**.
2. **Loader patch set and scheduler-hook assertions (DEC-64).** The packaging tool applies P1–P6, P5b and B1 and checks A1–A9 (assertion-only rows); **each asserts its exact match count and a failure is `CFW2011`** (naming the patch or assertion and the file):

   | ID | File | Change | Count 11.0.0 (tested) | Count 10.0.9 / 10.0.14 (evidence only) | Why |
   | --- | --- | --- | ---: | ---: | --- |
   | P1 | `dotnet.js` | feature probe `new WebAssembly.Module(bytes)` → `WebAssembly.validate(bytes)` | 1 | 0 (the .NET 10 loader has no byte-compile probe; the post-condition carries the guarantee) | compile from bytes is forbidden; `validate` is not |
   | P2 | `dotnet.js` | the `compileStreaming` / `new WebAssembly.Module(buf)` / `WebAssembly.compile(buf)` branch → require the asset to already be a `WebAssembly.Module`; **the response variable is captured, not hard-coded** | 1 | 1 | the loader then calls `WebAssembly.instantiate(module, imports)`; S11: a hard-coded name passed its count on .NET 10 and broke the first request |
   | P3 | `dotnet.runtime.js` | `new Function("proxy", …)` (debugger proxy) → throw; the argument is captured | 1 | 1 | dead in Release |
   | P4 | `dotnet.runtime.js` | 3× jiterpreter `new WebAssembly.Module(` → throw | 3 | 3 | dead with DEC-04 |
   | P5 | `dotnet.js` | literal Node `import()` of `process`, `fs`, `url` or `module` → throw | 4 | 3 | Wrangler's bundler resolves literal specifiers; branches are Node-only |
   | P5b | `dotnet.runtime.js` | literal Node `import("process")` (two sites) → throw (self-contained replacement) | 0 | 2 | found only because Wrangler failed on .NET 10; the post-condition and the `node-builtin-import` scan rule now cover it |
   | P6 | `dotnet.native.js` | `await import("node:module")` (or `"module"`) → throw | 1 | 1 | same; Node-only branch |
   | B1 | boot config | `resolvedUrl: X` → `buffer: X, resolvedUrl: "bundle://X"` | per asset | per asset | assemblies supplied as ArrayBuffers (the loader still wants a string `resolvedUrl`) |
   | A1 | `dotnet.runtime.js` | assertion only: the timer tick is a named function | 1 | 1 | the DEC-69 scheduler hook needs it (S10) |
   | A2 | `dotnet.runtime.js` | assertion only: a single native timer slot | 1 | 1 | one timer multiplexes all managed timers (S10 §4) |
   | A3 | `dotnet.runtime.js` | assertion only: the background-exec flag | 1 | 1 | rescue of cancelled timeouts |
   | A4 | `dotnet.runtime.js` | assertion only: `safeSetTimeout` call sites | 3 | 3 | the fallback wraps this entry point |
   | A5 | `dotnet.native.js` | assertion only: the glue exports `safeSetTimeout` (shape-tolerant: optional whitespace, either quote style) | 1 | 1 | relinked and prebuilt glue both pass (S11 §9) |
   | A6 | `dotnet.native.js` | assertion only: the `safeSetTimeout` body (shape-tolerant) | 1 | 1 | same |
   | A7 | `dotnet.native.js` | assertion only: the glue exports `Module.runtimeKeepalivePush` | 1 | 1 | keepalive balance of the fallback |
   | A8 | `dotnet.native.js` | assertion only: the glue exports `Module.runtimeKeepalivePop` | 1 | 1 | same |
   | A9 | `dotnet.native.js` | assertion only: the glue exports `Module.maybeExit` | 1 | 1 | a missing export fails the build (and the host install) |

   **This table is the single definition of the patch set and the A1–A9 assertions; DEC-64 refers to it.** Counts are exact per tested runtime version (no ranges; a `0` is an assertion that still fails if the construct appears). The **initial tested-version list is .NET 11.0.0 (single-thread Mono, relinked glue)**; the .NET 10 columns are S11 evidence from an adapted set and **.NET 10 is not a supported target**. A new tested version adds a column.

   S1's P7–P9 (environment-detection diagnostics and the audit `import()` shim) are **not shipped**. P5/P6 apply only with Node compat off (DEC-46). Patterns must tolerate both the relinked and the prebuilt (minified) glue shapes. The packaging task also pre-checks the runtime-pack version against the tested-version list (`CFW2008`; policy in §9.1) and checks the post-conditions of DEC-64.
3. **Runtime codegen facts (DEC-50, corrected by S1).** Release `dotnet.native.js` has no `eval`/`new Function`; `dotnet.runtime.js` has one `new Function` (debugger proxy) and three jiterpreter `new WebAssembly.Module` sites, patched dead by P3/P4; there is no Debug-gated interop `new Function` and no `cspPolicy`; Debug and Release `dotnet.runtime.js` are byte-identical. Deploys use Release so that `cfw-scan` is clean; **no `DYNAMIC_EXECUTION` relink**.
4. **Webcil off (DEC-17), `.bin` Data imports (DEC-29).** Settled by S1: identical size, deploy time and Startup Time within noise.
4a. **Global-scope restrictions (DEC-15).** `host.mjs` performs no async I/O, timers, `Math.random()`, `Date.now()` or random-value generation outside a request; isolate ids are created lazily; init runs on first use (Lazy). Eager is removed (§3.5).
4b. **Request-context linger and async-call lock (DEC-65, DEC-69).** Sequential: the pump is required for `fetch`, `queue` and `scheduled` (the last proven locally only), needed for Workflow steps only under `cf dev`, not needed in DO RPC, DO `fetch` or `alarm()`. **Overlapping (S10): every async managed call, in every entry kind including DO classes, takes the per-isolate FIFO lock; the request lingers until Mono is idle; sync calls bypass the lock.** Lock timeouts return 503 with `X-CFW-Reason` (`lock-timeout`, `runtime-suspect`, `lock-reentry`); a suspect state reuses the DEC-68 flag and recycle. Verified by **WT-ASYNC-SEQ** and **WT-ASYNC-PAR**. The lock state is module-scope, so DO instances sharing an isolate share it. **Scheduler fallback and build stamp (DEC-69):** the host wraps `Module.safeSetTimeout`, catches only workerd's `Disallowed operation called within global scope` refusal, fires the entry from a live context and counts a thrown `ExitStatus` (DEC-68); the generated host carries a build stamp that is checked at deploy. Settled for Worker `fetch` and DOs; other entry kinds per OQ-31.
5. **Environment detection (DEC-46).** The template sets compat date ≥ 2026-11-17 and `compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"]`, which puts the loader on the shell path (Emscripten still reports `ENVIRONMENT_IS_WORKER` because `WorkerGlobalScope` exists; both work). Masking `process` during init is a proven fallback. With Node compat on, the loader takes its Node paths and still initialises; combining Node compat with P5/P6 fails. `CFW2010` warns if the config re-enables Node compat. Other platform facts used by the host: `FinalizationRegistry`/`WeakRef` are available (`enable_weak_ref`, default since 2025-05-05); the new module registry (default since 2026-11-17) provides `import.meta.url`.
6. **Native build.** `dotnet.native.wasm` is **relinked locally** (default `InvariantGlobalization=true`, DEC-48), so the `wasm-tools` workload is a prerequisite.
7. Threads, `SharedArrayBuffer`, `Worker` use: none.

### 6.2 Entry points (DEC-71)

JSExport surface: `public static class Cloudflare.Workers.Internal.Entry` (`[EditorBrowsable(Never)]`; `[JSExport]` methods must be public) **in `Cloudflare.Workers.dll`** (not generated; trim roots are preserved by `DynamicDependency` attributes; **library-assembly JSExport survival of trimming is the first P1 exit item**, fallback: a source-file shim shipped into the user project by the SDK). The host reads it with `getAssemblyExports("Cloudflare.Workers")`. **Rules:** async entries return only `Task`, `Task<int>` or `Task<string>`; byte/frame results are pulled with the sync `byte[] TakeResult(int id)`; sync entries may return `byte[]` directly. The generator decides sync or async per handler from its return type. There is no `Entry.Init`: dispatcher registration is a `[ModuleInitializer]` in the user assembly calling `Entry.Register(...)` (DEC-75).

| Entry | Signature | Purpose |
| ------- | ----------- | --------- |
| `Route` | `static int Route(string method, string path)` | **Sync, called first by the host.** Returns `handlerIndex * 2 + asyncBit` (`asyncBit` 1 = the handler is async), or **−404** (no route) / **−405** (method not allowed). The host decides lock or no lock from the bit **before** calling the handler (DEC-75). |
| `HandleFetch` / `HandleFetchAsync` | `static byte[] HandleFetch(int handlerIndex, int envH, int ctxH, byte[] requestFrame)` / `static Task<int> HandleFetchAsync(int handlerIndex, int envH, int ctxH, byte[] requestFrame)` | HTTP trigger. A sync handler runs through `HandleFetch` **without the lock**; an async handler runs through `HandleFetchAsync` **under the lock** and the host pulls the frame with `TakeResult`. A negative `handlerIndex` (from `Route`) makes `HandleFetch` build the **404/405 response on the sync path, without the lock** (middleware and logging still apply). |
| `HandleScheduled` / `…Async` | `static void HandleScheduled(int handlerIndex, int envH, int ctxH, string cron, double scheduledTimeMs)` / `static Task HandleScheduledAsync(…)` | Cron; `handlerIndex` and the async flag come from the manifest `scheduled` entry. |
| `HandleQueue` / `…Async` | `static byte[] HandleQueue(int handlerIndex, int envH, int ctxH, string queueName, byte[] batchFrame)` / `static Task<int> HandleQueueAsync(…)` | Queue consumer (`async` flag from the manifest `queues` entry); the frame carries ack/retry instructions. |
| `CreateObject` | `static int CreateObject(int typeId, int ctxH, int envH)` | DO construction only (sync). |
| `InitObjectAsync` | `static Task InitObjectAsync(int objH)` | Runs `OnInitAsync` once per object (the lock-protected ready promise, DEC-74). |
| `InvokeObject` / `…Async` | `static string InvokeObject(int objH, int methodId, string argsJson)` / `static Task<string> InvokeObjectAsync(…)` | DO RPC (JSON in, JSON out). **The async flag is static per method:** the manifest `rpc` entries carry `"async": true\|false`, emitted into the generated `worker.mjs` class, which calls the right variant. |
| `ObjectFetchAsync` | `static Task<int> ObjectFetchAsync(int objH, byte[] requestFrame)` | DO `fetch`; result id. |
| `ObjectAlarmAsync`, `ObjectWebSocket*Async` | `static Task` | DO alarm and WebSocket handlers. |
| `RunWorkflowAsync` | `static Task<string> RunWorkflowAsync(int typeId, int envH, string instanceId, double timestampMs, string payloadJson, int stepH, string? invocationToken)` | Workflow run (**separate arguments, not a single `eventJson` envelope**; P4, IMP-61). |
| `RunCallbackAsync` | `static Task<int> RunCallbackAsync(int callbackId, string? invocationToken)` | Step callbacks (DEC-28); the result id's bytes are a frame `ok\n<json>` / `err\n<name>\n<message>` / `nonretryable\n<name>\n<message>`; re-entrant (DEC-73). JS imports: `wfStep(token, stepHandle, op, name, argsJson, callbackId)` and `wfClient(env, binding, op, argsJson)`; errors cross as `CFW:wf:<ErrorName>: message`. |
| `TakeResult` | `static byte[] TakeResult(int id)` | Pulls (and frees) a byte/frame result. |
| `ReleaseHandle` | `static void ReleaseHandle(int h)` | Frees .NET-side wrappers. |
| `Register` | `static void Register(IDispatcher dispatcher)` (not a JSExport) | Called by the generated `[ModuleInitializer]`. |

JSImport surface (module `cfw`, DEC-71): async host operations return `Task<int>` (a host result id); .NET pulls with the sync imports `byte[] TakeBytes(int id)`, `byte[] TakeSchema(int id)`, `int[] TakeI32(int id, int col)`, `double[] TakeF64(int id, int col)`, `string[] TakeStr(int id, int col)`. Sync host operations (DO storage SQL, env lookups) return `byte[]`/`string`/`int` directly.

### 6.3 Frame format (DEC-13, US-RT-05)

All structured data crosses as **one `byte[]`** (copy), **one string** or **typed column arrays**, never as `JSObject` graphs. **Async results never return `byte[]` directly (DEC-71):** the call returns a result id and the receiver pulls (`TakeResult`, `TakeBytes`, `TakeI32`/`TakeF64`/`TakeStr`, `TakeSchema`).

```
Frame := u8 version | u8 kind | u16 flags | u32 headLen | head[headLen] | body[…]
head  := UTF-8 text, newline-separated records, tab-separated fields (no JSON for the hot HTTP path)
```

HTTP request head: `METHOD \n URL \n header-count \n name:value …`. Header names are lower-cased by JS. Response head: `STATUS \n header-count \n name:value …`. Body: raw bytes.

Binding calls use a **JSON body** written with `Utf8JsonWriter` and parsed with `Utf8JsonReader` (no object graph; DEC-11 (b)). D1 results are returned in **raw/array** form with `columnNames` to avoid JS-side object construction and per-cell property lookups:

```json
{"columns":["id","amount_cents"],"rows":[[1,1250],[2,300]],"meta":{"duration":0.3,"changes":0,"last_row_id":0,"rows_read":2,"rows_written":0,"served_by_region":"WEUR","served_by_primary":true}}
```

**Large results (S9, DEC-13, DEC-71).** D1 results beyond **8 KB or 32 rows** and Workflow step outputs cross as **typed columns pulled per column** (`TakeI32`, `TakeF64`, `TakeStr`, plus a **schema frame** with the column names and kinds, so the layout is data-driven) after `JSON.parse` in the host, instead of the frame above: 100 rows cost 0.43 ms this way against 3.7–7.4 ms for any .NET parser, and a 1 MiB step output 27 ms against 220–411 ms. The array-row frame above (12.2 KB against 18.4 KB for 100 rows) is the fallback. `JSON.parse` yields doubles, so `int`/`long` extraction needs explicit range checks.

Interop budget: ≤ 6 crossings (JS↔.NET) per simple HTTP+D1 request (request in, d1 call + column pulls counted as one operation, response out, handle release batched); tracked in perf tests (US-RT-05).

### 6.4 Supported value types across the boundary

| .NET type | Transport | Notes |
| ----------- | ----------- | ------- |
| `string`, `bool`, `int`, `double` | direct JSImport/JSExport scalar | |
| `long` | scalar annotated `[JSMarshalAs<JSType.Number>]`; `double` when \|v\| ≤ 2^53 else error (`D1`, JSON) | DEC-27; `JSBigInt` path not used; **no `long[]`**. |
| arrays | `byte[]`, `int[]`, `double[]`, `string[]`, `object[]` only | **no `long`, `bool` or `char` arrays** (DEC-71). |
| `byte[]` | copy | `Span<byte>` allowed only inside a call, never as JSImport parameter. |
| `DateTimeOffset` | ISO-8601 text in JSON/SQL | `DateTime`↔`Date` interop avoided in core (timezone costs). |
| `Task`/`Task<int>`/`Task<string>` | Promise ↔ Task | **Only these three**; `Task<byte[]>` is illegal (DEC-71); byte results are pulled by id. |
| JSON-serialisable POCO | UTF-8 JSON via source-gen context | |
| `JSObject` | **avoided** in public API | Each allocates a GC handle; only inside `Cloudflare.Workers.Internal`. |

### 6.5 Handle lifetime

- JS-side handle table maps small integers to `env`, `ctx`, DO `ctx`, `step`, request-scoped objects. Request handles are released in `finally` after the response is built; DO and Workflow handles are released when the JS object is garbage collected (via `FinalizationRegistry`, available through `enable_weak_ref`; S1 proves the handle-release path) and by `ReleaseHandle` on explicit completion.
- .NET side never holds `JSObject`; it holds integers.
- Leak test (US-RT-06): 100 k requests must not grow the handle table (tests §14.5).
- **S1 evidence ([spike-s1-result.md](spike-s1-result.md) §4h):** `FinalizationRegistry` callbacks fire in workerd (99.3–99.6 % of dropped JS objects finalised after 100 000 local requests = 5 M JS proxies + 5 M managed callbacks); linear memory plateaus after ~40 k requests (79.8–95.8 MB); a 5,000-request deployed run had 0 failures across 5 isolates (low per-isolate volume; it cannot show a plateau in one long-lived isolate). **Policy:** call `Dispose()` explicitly on hot-path proxies — recommended on first principles (it frees the JS-side handle immediately). The measured 79.8 MB (explicit) vs 95.8 MB (implicit) is **one run per arm and one coarse growth step: an observation, not a measured saving**.

### 6.6 Error mapping (US-RT-04)

- JS → .NET: JS wrappers catch exceptions and return an **error frame** (`kind=Error`, head: `name \n message \n stack`). .NET maps to typed exceptions: `D1Exception`, `FetchException`, `KvException`, `R2Exception`, `DurableObjectException`, `WorkflowException`, generic `HostException`. Rejected promises that escape wrappers surface as `JSException` and are wrapped.
- .NET → JS: unhandled exception in HTTP handler → 500 `application/problem+json`-style minimal body (detail hidden unless `CloudflareDetailedErrors=true` in `Development` mode) + structured log entry with exception type, message, stack. In workflow steps: `NonRetryableException` → JS `NonRetryableError`; others rethrown as `Error(name, message)` so the platform retries.
- **Lock timeouts (DEC-69).** A waiter that exceeds `CloudflareLockTimeoutMs` gets **503 with `X-CFW-Reason: lock-timeout`**; a holder that exceeds `CloudflareHoldTimeoutMs` makes the runtime *suspect*: later calls fail fast with **503 `X-CFW-Reason: runtime-suspect`** and the host recycles the isolate (DEC-68 mechanism; in-flight requests on it fail with 1102). Not a `DotnetRuntimeDeadException`: the runtime is not known to be dead.
- **Dead runtime (DEC-68).** If the host sees `ExitStatus` / `Program terminated with exit(1)` or `Runtime module already loaded`, the failing request gets a structured 500 mapped to `DotnetRuntimeDeadException` (a `HostException`), later requests on that isolate fail fast, and the host forces an isolate recycle (§6.8).
- Messages MUST NOT include secret values (US-SEC-01); binding wrappers never format arguments.

### 6.7 Cancellation

`WorkerContext.CancellationToken` (the single request-scoped token; `WorkerRequest` has no token) is a `CancellationToken` that the host cancels when the invocation ends and, **where the platform delivers it, when `request.signal` fires on client disconnect** (compat dates ≥ 2026-11-17, `enable_request_signal`; DEC-49). **`request.signal` is not delivered under `cf dev`** (P2 WT-HTTP, IMP-50): a client that aborts during an async handler does not interrupt it, and a request queued for the call lock and then abandoned still runs; it also never fired in S10 §15 deployed **(verify deployed)**. **The token is guaranteed only at invocation end** (it fires exactly once, when the invocation ends). `Fetch` passes an `AbortController` id; cancellation triggers `controller.abort()` and the Task throws `OperationCanceledException`. D1 calls honour cancellation only before dispatch (platform API lacks abort) — documented.

### 6.8 Memory (US-RT-06)

- Isolate limit 128 MB includes linear memory and **wasm memory never shrinks**, so the 64 MB budget (50 % of 128 MB) is checked against the high-water. Linear memory grows in 20 % steps (32, 38.4, 46.1, 55.4, 66.5, 79.8, 95.8, 115, 138 … MiB) and is 2–3× the live managed heap for object data and 1.4–2× for byte arrays; it follows allocation churn too (S9: 60 × 1 MiB operations peak at 55–80 MiB with a ≤ 11 MB live heap), so budgets are per request allocation volume plus live data, with about **20 MB live managed data per isolate** as the documented retained-state budget (§5.2). Each DO activation has its own isolate and its own 128 MB limit (DEC-41); the budget is 64 MB (DEC-37).
- **Properties and defaults (DEC-48, DEC-67; S8).** **`MONO_GC_PARAMS` applies on wasm** (via `withEnvironmentVariable` or the boot config `WasmEnvironmentVariable`); only `nursery-size` is a useful key (`soft-heap-limit`, `default-allowance-ratio`, `evacuation-threshold`, `no-dynamic-nursery` made no measurable difference); `mode=`, `minor=split` and `major=marksweep-conc` abort runtime start. Defaults: **`nursery-size=2m`** (the default 4 MiB nursery peaks one to two steps higher: 66.5 / 95.8 / 165.6 MiB against 46–55 / 79.8 / 138), **no soft limit, default initial heap, no max-heap cap**. `EmccInitialHeapSize` (multiple of 16384, `-s INITIAL_MEMORY`) and `EmccMaximumHeapSize` are link-time flags that need the relink (the default build relinks; without it the SDK fails the build). `CloudflareHeapInitialMB` is capped at **64**: 128 MiB instantiates and serves, 160 MiB and 192 MiB fail at instantiate and leave the isolate dead. `EmccMaximumHeapSize` and `max-heap-size` do not give a catchable OOM for small-object growth (fatal Mono abort, `ExitStatus`), only for arrays; they are opt-in with a "dead runtime" warning. An explicit `GC.Collect()` after a large transient operation lowers the peak by about one growth step and costs one full GC; it is an **app option, not an SDK default**.
- **At the limit (observed, S8; non-contractual; the budget is 64 MB, §5.2).** On the test account the platform served linear memory up to 165.6 MiB, replaced the isolate between requests from 198.8 MiB, and a single request growing past ≈ 238 MiB failed with HTTP 503 `error code: 1102` (outcome `exceededMemory`, log "Worker exceeded memory limit."); a DO surfaces `Durable Object's isolate exceeded its memory limit and was reset.`; the next request gets a fresh isolate and pays a cold start. One account, one colo (AMS), one day. **Dev note:** under `cf dev` the Worker and every DO instance share **one isolate, one .NET runtime and one linear memory**, so local runs under-report isolation and memory use.
- **Dead runtime (DEC-68, TR-20).** A fatal exit (GC abort, failed instantiate) leaves the runtime dead for the isolate; the host detects it, fails fast, and forces a recycle by a deliberate JS-memory allocation after the response (`ctx.waitUntil`), in the Worker and inside the DO (`ctx.abort()` does not recover a DO). The Workflow case is untested.
- Request body buffer cap default **4 MiB** (`CloudflareMaxBodyBytes`; 1 MiB for Workflow step outputs, which is sufficient for transient cost); exceeding returns 413.
- CI measures memory high-water with a load test (`PT-MEM`, including the 1 MiB step-output case).

### 6.9 Startup (DEC-15, DEC-34) and plan implications

See §3.5. Lazy is the only mode (DEC-15); there is no startup property. **Gates:** hard startup budgets use the `startup_time_ms` reported on deploy / versions upload (source: `cf workers versions get <id or latest> --worker <name>` JSON, or the `Worker Startup Time: N ms` line of `cf deploy` / `cf workers versions create`; S5, DEC-34). `cf workers check` (JSON with bundle size and CPU profile; it does **not** report `startup_time_ms`) is a **local measurement for profiling and regression trends only**; `eng/perf` records it in the size report and raises warnings, not failures. Error 10021 is documented under Troubleshooting with three causes: *startup exceeded CPU time*, *startup exceeded memory limit*, and *disallowed operation within global scope* (async I/O, timers, random values); next steps: confirm nothing runs at module scope that needs a timer, random values or I/O, trim, disable AOT, move work out of static initialisers. Also documented: **S1 confirmed that `Date.now()`/`performance.now()` read 0 at module scope and do not advance during CPU work on a deployed Worker**, so static initialisers must not depend on `DateTime.UtcNow`, and in-Worker clocks must not be used for timing (DEC-34). Plan implications: §3.5.

### 6.10 Serialization

- All JSON uses source-generated contexts, **declared by the user** (P2, IMP-22): a partial `JsonSerializerContext` with `[JsonSerializable]` for every type that appears in handler signatures, DO RPC signatures, Workflow input/output/step results, queue messages, KV/DO KV values and `[D1Row]` types needing JSON columns. The `JsonContextGenerator` finds every context and every `ReadFromJsonAsync<T>()` / `WriteAsJson<T>()` call and emits parameterless extensions over the context (the STJ generator cannot see our generator's output, so there is no generated `WorkersJsonContext`). **`CFW0006`:** a used type is not covered by any context, an open type parameter, or a reflection `JsonSerializer` overload. Returning a POCO as JSON is deferred (a later P2 item).
- Reflection-based overloads are not rooted; calling them yields analyzer `CFW0006`.
- **Memory and CPU (S9, DEC-11).** No memory blocker at 1 MiB: one operation allocates 1.7–3.3 MB and peaks at 14–20 MB managed over a 4 MB base. **CPU is the cost:** STJ deserialises 1 MiB in ≈ 0.41 s and serialises in ≈ 0.23 s on a deployed interpreter isolate (AOT, DEC-66: 6–19× faster). Large payloads therefore go through JS (§6.3); the SDK documents the cost and warns (diagnostic or docs) about large `WorkerRequest.ReadFromJsonAsync<T>` payloads (≳ 50 KB). The default encoder escapes non-ASCII and HTML-sensitive characters; documented.
- Limits surfaced as exceptions with documented numbers: Workflow step result ≤ 1 MiB; D1 row/blob ≤ 2 MB, statement ≤ 100 KB, ≤ 100 bound params; Queue message ≤ 128 KB including ~100 bytes of metadata, `sendBatch` ≤ 100 messages / 256 KB ([Queues limits](https://developers.cloudflare.com/queues/platform/limits/)), validated client-side before the call; DO RPC payload limits per platform (see the Durable Objects limits page).

## 7. API specification

All code is C# 15 / .NET 11. Names are final unless marked **(proposed)**. Every public type has XML docs; `CS1591` is an error (US-DOC-04). Namespaces: `Cloudflare.Workers`, `.Http`, `.Bindings`, `.D1`, `.DurableObjects`, `.Workflows`, `.Logging`, `.Hosting`.

### 7.1 Program and host builder (US-ENV-10)

```csharp
// Program.cs
using Cloudflare.Workers;

var builder = WorkerApplication.CreateBuilder(args);

builder.Services.AddSingleton<IClock, SystemClock>();          // analysed at compile time
builder.Services.AddScoped<OrderService>();                    // per invocation
builder.UseMiddleware<ExceptionMiddleware>();
builder.UseWhen<AuthMiddleware>(ctx => ctx.IsHttp && ctx.Request.Path.StartsWith("/orders"));
builder.Logging.SetMinimumLevel(LogLevel.Information);

builder.Build().Run();
```

```csharp
public sealed class WorkerApplicationBuilder
{
    public ServiceRegistrations Services { get; }        // not an IServiceCollection; recorded for generator
    public LoggingOptions Logging { get; }
    public WorkerApplicationBuilder UseMiddleware<T>() where T : class, IWorkerMiddleware;
    public WorkerApplicationBuilder UseWhen<T>(Func<WorkerContext, bool> predicate) where T : class, IWorkerMiddleware;
    public WorkerApplication Build();
}
public sealed class WorkerApplication { public void Run(); }   // returns immediately; validates that the generated [ModuleInitializer] registered the dispatcher (DEC-75)
```

`ServiceRegistrations` methods (`AddSingleton<TService>`, `AddSingleton<TService, TImpl>`, `AddScoped<…>`, `AddTransient<…>`) are **markers**: the generator reads the invocation syntax and emits a `ServiceFactory` with direct constructor calls. Conditional or looped registrations are rejected (`CFW0010`) because they cannot be analysed. Constructor parameters can be: other registered services, the user's `Env` (DEC-72), `ILogger<T>`, `IFetch`, `TimeProvider`, `WorkerContext` (scoped). Singletons are per-isolate.

### 7.2 Handler model (US-HTTP-01…09, US-TRG-01…03)

```csharp
public class HelloHandlers(ILogger<HelloHandlers> logger)   // add `Env env` to the constructor when a handler needs bindings (an unused parameter would raise CS9113)
{
    [CloudflareWorker("Hello")]
    public WorkerResponse Hello(
        [HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name)
    {
        logger.LogInformation("Saying hello to {Name}", name);
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteString($"Hello, {name}!");
        return res;
    }
}
```

Attributes:

```csharp
[AttributeUsage(AttributeTargets.Method)]
public sealed class CloudflareWorkerAttribute(string name) : Attribute { public string Name { get; } }   // names one handler

[AttributeUsage(AttributeTargets.Parameter, AllowMultiple = true)]      // stack several for several methods
public sealed class HttpRouteAttribute(string method, string route) : Attribute
{
    public string Method { get; }      // "GET", "POST", … (upper-case)
    public string Route { get; }       // template, e.g. "orders/{id:int}"
}
[AttributeUsage(AttributeTargets.Parameter)] public sealed class CronTriggerAttribute(string schedule) : Attribute { … }   // 5-field
[AttributeUsage(AttributeTargets.Parameter)] public sealed class QueueConsumerAttribute(string queue) : Attribute
{
    public int MaxBatchSize { get; init; } = 10;  public int MaxBatchTimeoutSeconds { get; init; } = 5;        // max 100 / 60
    public int MaxRetries { get; init; } = 3;     public string? DeadLetterQueue { get; init; }              // max retries 100
}
[AttributeUsage(AttributeTargets.Property|AttributeTargets.Method|AttributeTargets.ReturnValue)]
public sealed class QueueOutputAttribute(string queue) : Attribute { … }     // Should
```

**Queue consumers (P2, IMP-51).** Message bodies are decoded **per message** (`QueueBatch<T>.Parse`): an undecodable body (wrong shape, `null` for a non-nullable type) is **isolated** (logged as a warning with the id, queue, body type and the serializer's reason, never the body; retried alone with `Retry()`, so it reaches the dead-letter queue after the maximum retries; excluded from the handler's batch); **if no message of a delivery decodes, the handler is skipped** and the invocation still succeeds; only a frame that is not JSON at all fails the invocation. An **explicit `Ack()` survives a later exception** (an exception without it retries that message only). **Queue message bodies are JSON-serialised only in the POC** (through the user's `JsonSerializerContext`; a non-JSON body type is not supported and is deferred; P2, IMP-35). Queues facts ([limits](https://developers.cloudflare.com/queues/platform/limits/), [configure](https://developers.cloudflare.com/queues/configuration/configure-queues/)): `max_batch_size` 10 (max 100); `max_batch_timeout` 5 s (max 60 s); `max_retries` 3 (max 100); consumer concurrency autoscales to 250; message ≤ 128 KB (including ~100 bytes of metadata); `sendBatch` ≤ 100 messages / 256 KB; 5,000 msg/s per queue; retention 4 days by default (60 s–14 days; Free fixed at 24 h); `delaySeconds` ≤ 24 h; consumer wall time 15 min. The `retry_delay` default is unconfirmed (so the attribute leaves it unset). `QueueProducer<T>.SendAsync/SendBatchAsync` validate message size and batch count client-side. The generated `triggers.queue({ name, deadLetterQueue, maxBatchSize, maxBatchTimeout, maxConcurrency, maxRetries, retryDelay, visibilityTimeoutMs })` maps these properties.

HTTP types (lightweight, own):

```csharp
public abstract class WorkerRequest
{
    public string Method { get; }
    public Uri Url { get; }
    public string Path { get; }
    public QueryCollection Query { get; }
    public HeadersCollection Headers { get; }            // case-insensitive
    public ValueTask<string> ReadAsStringAsync();
    public ValueTask<byte[]> ReadAsBytesAsync();
    public ValueTask<T?> ReadFromJsonAsync<T>(JsonTypeInfo<T> typeInfo);    // + parameterless generated extension over the user's context
    public ValueTask<FormData> ReadFormAsync();
    public WorkerResponse CreateResponse(HttpStatusCode status = HttpStatusCode.OK);
}
public abstract class WorkerResponse
{
    public HttpStatusCode StatusCode { get; set; }
    public HeadersCollection Headers { get; }
    public void WriteString(string text, string contentType = "text/plain; charset=utf-8");
    public void WriteBytes(ReadOnlySpan<byte> bytes, string contentType = "application/octet-stream");
    public void WriteAsJson<T>(T value, JsonTypeInfo<T> typeInfo, HttpStatusCode? status = null);  // + parameterless generated extension
    public void SetCookie(Cookie cookie);
    public void Redirect(string location, bool permanent = false);
}
public sealed class WorkerContext
{
    public string InvocationId { get; }  public HandlerDefinition Handler { get; }
    public IDictionary<object, object> Items { get; }
    public CancellationToken CancellationToken { get; }           // request-scoped; for HTTP it is linked to request.signal (DEC-49)
    public ILogger GetLogger(string categoryName);
    public WorkerEnv EnvBase { get; }                             // library type (DEC-72); the generator adds an extension property `Env` on WorkerContext returning the user's Env
    public WorkerRequest? Request { get; }  public bool IsHttp { get; }
}
```

The generator emits `public static class WorkerContextEnvExtensions { extension(WorkerContext ctx) { public Env Env => (Env)ctx.EnvBase; } }` (a C# 14 extension property), so `ctx.Env.Db` works in user code. (The write methods are synchronous because the body is buffered; there are no `…Async` write variants.) A handler method has exactly one trigger parameter, which carries `[HttpRoute]` (one or more), `[CronTrigger]` or `[QueueConsumer]`; further parameters bind route values by name or are `WorkerContext`/`CancellationToken`.

Return handling: handlers may return `void`, `Task`, `WorkerResponse`, `Task<WorkerResponse>`, or a POCO/`Results` (Should). Output-binding POCO example:

```csharp
public sealed class CreateOrderResult
{
    [QueueOutput("jobs")] public OrderJob? Job { get; init; }
    public WorkerResponse Response { get; init; } = default!;
}
```

Router (generated): compile-time `switch` on method and path segments; static prefix first; route constraints compiled to inline checks; zero allocations for match; 404/405 handled with correct `Allow` header.

Route constraint set (US-HTTP-02): `int`, `long`, `guid`, `alpha`, `bool`, `minlength(n)`, `maxlength(n)`, optional `?`, catch-all `{*path}`.

Middleware:

```csharp
public interface IWorkerMiddleware { ValueTask InvokeAsync(WorkerContext context, WorkerDelegate next); }
public delegate ValueTask WorkerDelegate(WorkerContext context);
```

Generator inlines the middleware chain per trigger kind: no list/array of delegates allocated beyond one closure per invocation.

Cron / queue:

```csharp
[CloudflareWorker("Nightly")]
public async Task Nightly([CronTrigger("0 2 * * *")] CronContext cron, WorkerContext ctx) { … }   // CronContext: Schedule, ScheduledTime

[CloudflareWorker("ProcessJobs")]
public async Task ProcessJobs([QueueConsumer("jobs")] QueueBatch<OrderJob> batch)
{
    foreach (var msg in batch.Messages)
    {
        try { await Handle(msg.Body); msg.Ack(); }
        catch { msg.Retry(delay: TimeSpan.FromSeconds(30)); }
    }
}
```

Fetch client (US-HTTP-07):

```csharp
public interface IFetch
{
    ValueTask<FetchResponse> FetchAsync(string url, FetchOptions? options = null, CancellationToken ct = default);
}
public sealed class Fetch : IFetch                  // default implementation over globalThis.fetch; registered as a singleton
{
    public static Fetch Default { get; }
    public ValueTask<FetchResponse> FetchAsync(string url, FetchOptions? options = null, CancellationToken ct = default);
}
public sealed class FetchOptions { public string Method { get; init; } = "GET"; public HeadersCollection? Headers { get; init; }
    public ReadOnlyMemory<byte> Body { get; init; } public TimeSpan? Timeout { get; init; } public RedirectMode Redirect { get; init; } }
public sealed class FetchResponse { public int Status { get; } public bool Ok { get; } public HeadersCollection Headers { get; }
    public ValueTask<string> ReadAsStringAsync(); public ValueTask<byte[]> ReadAsBytesAsync();
    public ValueTask<T?> ReadFromJsonAsync<T>(JsonTypeInfo<T> typeInfo); }
```

### 7.3 Env and bindings (US-ENV-01…09, US-D1-*)

```csharp
using Cloudflare.Workers;
using Cloudflare.Workers.Bindings;

[WorkerEnv]
public partial class Env   // the generator completes it as `Env : WorkerEnv` (DEC-72)
{
    [D1Database("app-db")]                public partial D1Database Db { get; }          // env name DB, resource "app-db"
    [KvNamespace("cache")]                public partial KvNamespace Cache { get; }      // env name CACHE
    [R2Bucket("uploads")]                 public partial R2Bucket Uploads { get; }       // env name UPLOADS
    [QueueProducer("jobs")]               public partial QueueProducer<OrderJob> Jobs { get; }   // env name JOBS
    [DurableObjectBinding]                public partial DurableObjectNamespace<Counter> Counters { get; }   // env name COUNTERS
    [WorkflowBinding]                     public partial WorkflowBinding<OrderWorkflow, OrderInput, OrderResult> Orders { get; }  // ORDERS
    [ServiceBinding("auth")]              public partial ServiceBinding Auth { get; }    // env name AUTH
    [Var(Default = "https://api.example.com")] public partial string ApiOrigin { get; }  // env name API_ORIGIN
    [Secret]                              public partial Secret PaymentsApiKey { get; }  // env name PAYMENTS_API_KEY
    [KvNamespace("sessions", Name = "SESSION_STORE")] public partial KvNamespace Sessions { get; }   // explicit env name override
}
```

Rules:

- `[WorkerEnv]` class must be `partial`, non-generic, one per project (`CFW0009`). **The library defines `public abstract class WorkerEnv` (env handle and binding lookup, DEC-72); the generator makes the user's class derive from it.** The attribute `[QueueProducer("jobs")]` (class `QueueProducerAttribute`) and the type `QueueProducer<T>` do not collide (different kinds and arity).
- **Binding-name rule (DEC-30), identical for all binding attributes:** the *env binding name* (the JS `env` property) defaults to the **C# property name converted to UPPER_SNAKE_CASE** (`Db` → `DB`, `Cache` → `CACHE`, `Counters` → `COUNTERS`, `ApiOrigin` → `API_ORIGIN`) and can be overridden with the named argument `Name = "…"`. The **positional argument**, where present, is the *resource name*: D1 database name, KV namespace title, R2 bucket name, queue name, service name. For `[DurableObjectBinding]`/`[WorkflowBinding]` the resource is implied by the class. `[Var]`/`[Secret]` have no resource; for them an optional positional or `Name` argument is the env name. Two properties that resolve to the same env name are an error (`CFW0009`), and **the reserved names `CFW_QUEUES` and every name starting `CFW_` are rejected (`CFW0009`)**.
- Generated property implementation: lazily wraps `host.getEnvBinding(envHandle, "DB")` (the env binding name, not the resource name) into a small struct/class holding `(int envHandle, int bindingId)`. **Secrets** return a `Secret` struct whose `ToString()` is redacted; `Secret.Reveal()` returns the string; `[Var]` returns the plain string (or default).
- Env instance is **per invocation** (carries `envHandle`); stateless otherwise.
- Config fragment generation: §9.2.

Binding types (summary signatures):

```csharp
public readonly struct KvNamespace
{
    public ValueTask<string?> GetAsync(string key, CancellationToken ct = default);
    public ValueTask<T?> GetAsync<T>(string key, JsonTypeInfo<T> typeInfo, CancellationToken ct = default);
    public ValueTask<KvValue<byte[]>?> GetWithMetadataAsync(string key, CancellationToken ct = default);
    public ValueTask PutAsync(string key, string value, KvPutOptions? options = null, CancellationToken ct = default);
    public ValueTask DeleteAsync(string key, CancellationToken ct = default);
    public ValueTask<KvListResult> ListAsync(KvListOptions? options = null, CancellationToken ct = default);
}
public readonly struct R2Bucket { GetAsync, HeadAsync, PutAsync(key, bytes|string, R2PutOptions?), DeleteAsync, ListAsync }   // bodies buffered in v1
public readonly struct QueueProducer<T> {   // named QueueProducer<T>: Queue<T> collides with System.Collections.Generic.Queue<T> under ImplicitUsings
     public ValueTask SendAsync(T message, QueueSendOptions? o = null); public ValueTask SendBatchAsync(IEnumerable<T> messages, …); }
public readonly struct ServiceBinding   // [ServiceBinding("worker-name")]; `Name =` overrides the env name (DEC-30); fetch only (IMP-72)
{
    public ValueTask<WorkerResponse> FetchAsync(WorkerRequest request);                                   // returned as it is: a proxy, like the Durable Object stub
    public ValueTask<FetchResponse> FetchAsync(string url, FetchOptions? o = null, CancellationToken ct = default);   // a readable FetchResponse (a WorkerResponse has no readable body)
}
```

**Service bindings, as built (P5, IMP-72, `747d813`):** `[ServiceBinding("worker-name")] public partial ServiceBinding Name { get; }`; `FetchAsync(WorkerRequest)` returns a `WorkerResponse` to return as it is, `FetchAsync(string url, FetchOptions?, CancellationToken)` returns a readable `FetchResponse`; method, headers and body pass through; `Timeout` and `Redirect` do not apply. The host import `serviceFetchStart` wraps `env.NAME.fetch(new Request(...))` in `parking(...)` like `doFetchStart` (outbound park; the invocation token travels as `x-cfw-parent`, DEC-73). Manifest `{ "name", "type": "service", "worker" }`; **fragment: `NAME: bindings.worker({ worker: "<name>" })`** (verified against `@cloudflare/config` 1.0.0-rc.4: `bindings.worker({ worker, exportName?, props?, dev? })` is the service binding; there is no `bindings.service`). **Typed RPC, `exportName` and `props` stay deferred (Should, §20.4).**

Workers AI, Hyperdrive and Analytics Engine are Could (US-ENV-09) and ship as separate packages to keep the core small.

### 7.4 D1 (US-D1-01…07)

```csharp
public readonly struct D1Database
{
    public D1Statement Prepare(string sql);                                    // no I/O
    public ValueTask<IReadOnlyList<D1Result>> BatchAsync(IEnumerable<D1Statement> statements, CancellationToken ct = default);
    public ValueTask<D1ExecResult> ExecAsync(string sql, CancellationToken ct = default);
    public D1Session WithSession(D1SessionConstraint constraint = D1SessionConstraint.FirstUnconstrained);
    public D1Session WithSession(string bookmark);
}
public readonly struct D1Statement
{
    public D1Statement Bind(params ReadOnlySpan<D1Value> values);              // max 100
    public ValueTask<T?> FirstAsync<T>(CancellationToken ct = default) where T : IRowMapper<T>;    // generated mapper
    public ValueTask<D1Result<T>> AllAsync<T>(CancellationToken ct = default) where T : IRowMapper<T>;
    public ValueTask<D1RunResult> RunAsync(CancellationToken ct = default);   // writes; returns meta
    public ValueTask<D1RawResult> RawAsync(bool columnNames = false, CancellationToken ct = default);
    public ValueTask<T> FirstValueAsync<T>(CancellationToken ct = default);   // scalar: first column of the first row, e.g. SELECT COUNT(*); T ∈ long,int,double,string,bool,byte[],DateTimeOffset,Guid (+ nullable)
}
public readonly record struct D1Value
{
    public static D1Value Null { get; }                        // SQL NULL: there is NO implicit conversion from the null literal; a null string?/byte[]? variable converts to Null
    // implicit conversions from long, int, double, string, bool, byte[], DateTimeOffset, Guid
}
public sealed record D1Meta(double Duration, int Changes, long LastRowId, bool ChangedDb, long SizeAfter, int RowsRead, int RowsWritten, string? ServedByRegion, bool ServedByPrimary);
```

Row mapping (no reflection):

```csharp
[D1Row]
public sealed partial record Order(long Id, string Customer, long AmountCents, [property: Column("created_at")] DateTimeOffset CreatedAt);
```

The generator implements `IRowMapper<Order>` (static abstract interface member `static abstract T Map(ref D1RowReader r)`), reading by **ordinal** resolved once per result via column-name table (cached per statement shape). Money is stored as integer cents (`long AmountCents`), the idiomatic choice for D1 (DEC-35). `decimal` is not a D1 type; a `decimal` property is mapped from REAL only with info diagnostic `CFW0017`. Supported mapper types: `long`, `int`, `double`, `string`, `bool` (0/1), `byte[]`, `DateTimeOffset` (ISO text), `Guid` (text), nullable variants, enums (as integer or text via attribute); `decimal` only with `CFW0017`.

Usage:

```csharp
var order = await env.Db.Prepare("SELECT id, customer, amount_cents, created_at FROM orders WHERE id = ?1")
                        .Bind(id).FirstAsync<Order>();
var batch = await env.Db.BatchAsync([
    env.Db.Prepare("INSERT INTO orders(customer,amount_cents) VALUES(?1,?2)").Bind(c, cents),
    env.Db.Prepare("UPDATE stats SET orders = orders + 1")]);
```

**Scalars:** `await env.Db.Prepare("SELECT COUNT(*) FROM orders").FirstValueAsync<long>()`. Column kinds and names come from the result schema frame (DEC-71). Errors: `D1Exception` (message from D1, `StatementIndex` for batch; **`StatementIndex` is −1 under `cf dev` for a failing batch**, a local limitation: the platform does not name the failing statement there, P2, IMP-25). Int64 safety: DEC-27.

Sessions: `D1Session` exposes the same `Prepare/BatchAsync` and `GetBookmark()`; used for read replication ([D1 read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/)).

### 7.5 Durable Objects (US-DO-01…12)

```csharp
[DurableObject]
public partial class Counter(DurableObjectState state) : DurableObject(state)   // add `Env env` to the constructor when the object uses bindings (DEC-72)
{
    protected override ValueTask OnInitAsync()           // runs once per object as the lock-protected "ready" promise, awaited at the start of every event (DEC-74); never under blockConcurrencyWhile
    {
        State.Storage.Sql.Exec("CREATE TABLE IF NOT EXISTS counts(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
        State.Storage.Sql.Exec("INSERT OR IGNORE INTO counts(id,n) VALUES (1,0)");
        return ValueTask.CompletedTask;
    }

    public ValueTask<long> IncrementAsync(long by = 1)  // RPC method: public, returns Task/ValueTask/T
    {
        var n = State.Storage.Sql.Exec("UPDATE counts SET n = n + ?1 WHERE id = 1 RETURNING n", by).Scalar<long>();
        return ValueTask.FromResult(n);
    }

    public override async ValueTask AlarmAsync(AlarmInfo info) { … }
    public override ValueTask<WorkerResponse> FetchAsync(WorkerRequest req) { … }
    public override ValueTask WebSocketMessageAsync(WebSocketHandle ws, WebSocketMessage msg) { … }
}
```

Base type:

```csharp
public abstract class DurableObject
{
    protected DurableObject(DurableObjectState state);                   // called by derived classes: `: DurableObject(state)`; Env is a constructor parameter of the user class (DEC-72)
    protected DurableObjectState State { get; }
    protected virtual ValueTask OnInitAsync();
    public virtual ValueTask<WorkerResponse> FetchAsync(WorkerRequest request);
    public virtual ValueTask AlarmAsync(AlarmInfo info);
    public virtual ValueTask WebSocketMessageAsync(WebSocketHandle socket, WebSocketMessage message);
    public virtual ValueTask WebSocketCloseAsync(WebSocketHandle socket, int code, string reason, bool wasClean);
    public virtual ValueTask WebSocketErrorAsync(WebSocketHandle socket, string error);
}
public sealed class DurableObjectState
{
    public DurableObjectId Id { get; }  public DurableObjectStorage Storage { get; }
    public ValueTask BlockConcurrencyWhileAsync(Func<ValueTask> callback);
    public void WaitUntil(Task task);
    public void AcceptWebSocket(WebSocketHandle socket, params string[] tags);
    public IReadOnlyList<WebSocketHandle> GetWebSockets(string? tag = null);
}
public sealed class DurableObjectStorage
{
    public SqlStorage Sql { get; }  public KvStorage Kv { get; }
    public T TransactionSync<T>(Func<T> body);                  // sync delegates only (CFW0013)
    public ValueTask<long?> GetAlarmAsync();  public ValueTask SetAlarmAsync(DateTimeOffset when);  public ValueTask DeleteAlarmAsync();
    public ValueTask DeleteAllAsync();
}
public sealed class SqlStorage
{
    public SqlCursor Exec(string sql, params ReadOnlySpan<D1Value> bindings);        // synchronous
}
public sealed class SqlCursor   // a class, not a ref struct: usable across awaits in user code
{
    public T[] ToArray<T>() where T : IRowMapper<T>;  public T One<T>() where T : IRowMapper<T>;
    public T Scalar<T>();                                   // first column of the first row; T as for D1 FirstValueAsync<T>
    public IEnumerable<object?[]> Raw();  public string[] ColumnNames { get; }
    public int RowsRead { get; }  public int RowsWritten { get; }
}
```

**Numeric range (P3, IMP-56):** a JS number cannot tell INTEGER from REAL, so `SqlCursor.Raw()` and the typed reads **throw `D1Exception` for any numeric value ≥ 2^53** (an INTEGER or a REAL that large). Use `CAST(x AS TEXT)` for large integers and keep large REALs below 2^53. `OnInitAsync` must be idempotent (it re-runs from the start after a failure).

RPC and stubs:

- Public instance methods not inherited from `DurableObject` and returning `void`, `Task`, `Task<T>`, `ValueTask`, `ValueTask<T>` or `T` (sync) are RPC methods. Parameters/returns must be JSON-serialisable via the project context (`CFW0011` otherwise). Methods marked `[NotRpc]` are excluded.
- **Stub typing (DEC-36).** `DurableObjectNamespace<T>.Get(id)` and `.GetByName(name)` return `DurableObjectStub<T>`. The generator emits one **extension method on `DurableObjectStub<Counter>` per exposed RPC method**; instance members of the stub (`Id`, `FetchAsync`) are reserved names and an RPC method with such a name is reported by `CFW0011`. Extension methods are used because instance members always win over extension methods; the namespace's `Get`/`GetByName` therefore stay generic and carry no per-DO overloads.

```csharp
// generated (illustrative)
namespace Cloudflare.Workers.Generated;   // SDK adds a global using for it, like ImplicitUsings
public static class CounterRpcExtensions
{
    public static ValueTask<long> IncrementAsync(this DurableObjectStub<Counter> stub, long by = 1) { … }
}

// usage
var stub = env.Counters.GetByName("global");
long n = await stub.IncrementAsync(1);
WorkerResponse r = await stub.FetchAsync(req);   // instance member: forwards to the object's FetchAsync
```

```csharp
public readonly struct DurableObjectNamespace<T> where T : DurableObject
{
    public DurableObjectId IdFromName(string name);
    public DurableObjectId IdFromString(string id);
    public DurableObjectId NewUniqueId(DurableObjectOptions? o = null);
    public DurableObjectStub<T> Get(DurableObjectId id, GetOptions? o = null);
    public DurableObjectStub<T> GetByName(string name, GetOptions? o = null);     // locationHint option
}
public readonly struct DurableObjectStub<T> where T : DurableObject
{
    public DurableObjectId Id { get; }
    public ValueTask<WorkerResponse> FetchAsync(WorkerRequest request);
    // internal InvokeAsync(methodId, argsJson) used by generated extensions
}
```

- **Stateful Durable Object (Should, US-DO-09; DEC-59).** `DurableObject` is the plain base (platform `DurableObjectState State`, SQL/KV storage, RPC, alarms, WebSockets). **`DurableObject<TState>` derives from it** and adds one JSON-persisted value of type `TState`, exposed as `Data` (the name `State` is taken by the platform state on the base):

```csharp
public abstract class DurableObject<TState> : DurableObject where TState : new()
{
    protected DurableObject(DurableObjectState state) : base(state) { }
    protected TState Data { get; set; }          // loaded lazily; saved after each public RPC call returns
}

[DurableObject]
public partial class StatefulCounter(DurableObjectState state) : DurableObject<int>(state)
{
    public void Add(int n) => Data += n;
    public int Get() => Data;
}
```

  `Data` is stored as JSON (source-gen) under a reserved KV key and written after each public call returns; everything on the plain `DurableObject` (SQL, alarms, `FetchAsync`, WebSockets) is still available. Use the plain class when you manage storage yourself. Differences from Azure `TaskEntity<TState>` are in §8.
- The JS-callable class is generated with the same method names (camelCase preserved as written: `IncrementAsync` → `incrementAsync`, configurable via `[RpcName("increment")]`) and JSON arguments (US-DO-10).
- Alarms: `State.Storage.SetAlarmAsync(DateTimeOffset)`; `AlarmInfo(RetryCount, IsRetry)`.
- Config: the generator emits `exports.durableObject({ storage: "sqlite", state: "created" })` per class and `bindings.durableObject({ worker, exportName })` for the namespace binding. **Lifecycle (DEC-47, US-DO-13):** renaming a class is declared with `[DurableObject(RenamedFrom = "OldName")]`, which emits `OldName: exports.durableObject({ storage: "sqlite", state: "renamed", renamedTo: "NewName" })`; deleting one is declared with `[assembly: DeletedDurableObject("OldName")]`, which emits `state: "deleted"`. Sources: [cloudflare-config](https://developers.cloudflare.com/cf/projects/cloudflare-config/). Tests: GT-CONFIG snapshots and ET-DO-LIFECYCLE (a real deploy applies created → renamed → deleted).
- **Limitation — cold start per activation (DEC-41):** each DO activation (including a hibernated WebSocket DO waking, or an evicted object) runs in its own isolate and therefore starts its own .NET runtime (Lazy init inside the first event) before handling the message, so it pays the startup cost (**measured, S2:** DO activation CPU p95 188–201 ms, Worker-observed wall p95 394–506 ms; budgets in §5.2) and has its own memory high-water inside its own 128 MB. A Worker → DO call chain can pay two cold starts. Mitigations: keep DO classes and their dependency graph lean, avoid heavy work in `OnInitAsync`, minimise bundle size. There is no snapshot mitigation (DEC-43). Listed in the risk register (TR-11, TR-14) and the Troubleshooting docs.
- Hibernation: `AcceptWebSocket` registers; message events call `WebSocketMessageAsync`; per-socket state via `socket.SerializeAttachment(value, typeInfo)` and `DeserializeAttachment<T>(typeInfo)`.

### 7.6 Workflows (US-WF-01…09)

```csharp
[Workflow]
public partial class OrderWorkflow(Env env) : Workflow<OrderInput, OrderResult>   // Env by constructor; the generator constructs the class (DEC-72)
{
    public override async Task<OrderResult> RunAsync(WorkflowEvent<OrderInput> evt, WorkflowStep step)
    {
        var order = await step.DoAsync("reserve-stock", Reserve(evt.Payload),
            new StepConfig { Retries = new(Limit: 5, Delay: TimeSpan.FromSeconds(2), Backoff: Backoff.Exponential),
                             Timeout = TimeSpan.FromMinutes(2) });

        await step.SleepAsync("cool-off", TimeSpan.FromSeconds(30));

        var approval = await step.WaitForEventAsync<Approval>("await-approval", type: "approval", timeout: TimeSpan.FromHours(24));
        if (!approval.Payload.Approved) throw new NonRetryableException("Order rejected");

        var receipt = await step.DoAsync("charge", () => ChargeAsync(order));
        return new OrderResult(receipt.Id);
    }
}
```

Types:

```csharp
public abstract class Workflow<TIn, TOut>
{
    public abstract Task<TOut> RunAsync(WorkflowEvent<TIn> evt, WorkflowStep step);
}
public sealed record WorkflowEvent<T>(T Payload, DateTimeOffset Timestamp, string InstanceId);
public sealed class WorkflowStep
{
    public Task<T> DoAsync<T>(string name, Func<Task<T>> body, StepConfig? config = null);          // name: const (CFW0005)
    public Task<T> DoAsync<T>(string name, StepConfig config, Func<Task<T>> body);                  // overload with config before the body
    public Task DoAsync(string name, Func<Task> body, StepConfig? config = null);
    public Task SleepAsync(string name, TimeSpan duration);
    public Task SleepUntilAsync(string name, DateTimeOffset when);
    public Task<WorkflowEventEnvelope<T>> WaitForEventAsync<T>(string name, string type, TimeSpan? timeout = null);
    // StepName.For("charge", i) → "charge:<i>" for loops; constant base + deterministic primitive (int/long/string/enum) only
}
public sealed record WorkflowEventEnvelope<T>(T Payload, string Type, DateTimeOffset Timestamp);
public static class StepName
{
    public static string For(string constantBase, long value);
    public static string For(string constantBase, string value);
}
public sealed record StepConfig { public RetryPolicy? Retries { get; init; } public TimeSpan? Timeout { get; init; } }
public sealed record RetryPolicy(int Limit, TimeSpan Delay, Backoff Backoff = Backoff.Exponential);   // same fields as the platform's step retry config (limit, delay, backoff)
public enum Backoff { Constant, Linear, Exponential }
public sealed class NonRetryableException(string message) : Exception(message);
```

Platform defaults (documented, not duplicated in code when `config` omitted): 5 retries, 10 s delay, exponential, 10 min timeout. Step result serialised with source-gen JSON; > 1 MiB → `WorkflowException`. Default 10,000 steps (Paid; configurable to 25,000) **(verify)**.

Client (US-WF-05):

```csharp
public readonly struct WorkflowBinding<TWorkflow, TIn, TOut>
{
    public ValueTask<WorkflowInstance<TOut>> CreateAsync(TIn payload, string? id = null);
    public ValueTask<IReadOnlyList<WorkflowInstance<TOut>>> CreateBatchAsync(IEnumerable<WorkflowCreateOptions<TIn>> items);
    public ValueTask<WorkflowInstance<TOut>> GetAsync(string id);
}
public sealed class WorkflowInstance<TOut>
{
    public string Id { get; }
    public ValueTask<WorkflowStatus<TOut>> StatusAsync();
    public ValueTask PauseAsync();  public ValueTask ResumeAsync();  public ValueTask TerminateAsync();  public ValueTask RestartAsync();
    public ValueTask SendEventAsync<T>(string type, T payload);   // no JsonTypeInfo parameter (P4, IMP-61): payloads go through JsonInfoRegistry, a resolver the generated WorkerJson.g.cs fills from the project's contexts; primitives bypass System.Text.Json
}
public enum WorkflowState { Queued, Running, Paused, Errored, Terminated, Complete, Waiting, WaitingForPause, Unknown }
public sealed record WorkflowStatus<TOut>(WorkflowState State, TOut? Output, string? ErrorName, string? ErrorMessage);
```

The Workflow client does not have the stub problem: `WorkflowBinding<TWorkflow, TIn, TOut>` is fully generic with instance methods (`CreateAsync`, `CreateBatchAsync`, `GetAsync`) and `WorkflowInstance<TOut>` likewise, so the generator emits no extension methods for it.

Durable-Functions façade (Could, US-WF-08), as extension methods on `WorkflowStep` in a separate namespace `Cloudflare.Workers.Workflows.DurableStyle`: `CallActivityAsync<T>(name, Func<Task<T>>, StepConfig?)` → `DoAsync`; `CreateTimer(name, TimeSpan)` → `SleepAsync`; `WaitForExternalEvent<T>(name, type)`; no replay semantics added.

Determinism rules in `RunAsync` (enforced by analyzers CFW0002/CFW0005): wrap `DateTimeOffset.UtcNow`, `Guid.NewGuid()`, `Random`, I/O, and `IFetch.FetchAsync` calls inside `DoAsync`. Because `RunAsync` is re-executed after hibernation while steps are memoised by name, code outside steps runs again; keep it pure.

### 7.7 Logging (US-ENV-11)

```csharp
public interface ILogger { bool IsEnabled(LogLevel level); void Log(LogLevel level, EventId id, Exception? ex, string template, ReadOnlySpan<object?> args); IDisposable? BeginScope(string name, object? value); }
public interface ILogger<T> : ILogger { }
public enum LogLevel { Trace, Debug, Information, Warning, Error, Critical, None }
public static class LoggerExtensions { LogInformation(this ILogger l, string template, params ReadOnlySpan<object?> args) … }
```

The logger writes through a JSImport to JS `console.*` and **never references `System.Console`**, which ships 14 KB raw (27 KB raw / 12 KB gzip with its CoreLib dependencies) whenever it is referenced (S1, §5.2).

Message templates are processed with named holes (`{Name}`); the generator provides `[LoggerMessage]`-style partial method support in Should. Output is **one JSON object per `console.log/warn/error`** so Workers Logs index fields and `cf observability tail` shows them:

```json
{"level":"info","msg":"Saying hello to Ada","category":"Orders.HelloHandlers","invocation":"…","handler":"Hello","props":{"Name":"Ada"}}
```

Exceptions add `exception.type/message/stack`. Secrets are never logged by library code.

**MEL adapter (POC, US-ENV-12, DEC-45).** `Cloudflare.Workers.Logging.Extensions` provides an `ILoggerProvider` (`AddWorkersLogger`) modelled on MEL's `ConsoleLogger`: a **JSON formatter** shaped like `JsonConsoleFormatter` (one JSON object per `console.*` call, the format above) for Workers Logs and `cf observability tail`, and a **simple formatter** (`[level] category: message`) for local dev. It is implemented over `Microsoft.Extensions.Logging.Abstractions` only. It does not reference `Microsoft.Extensions.Logging.Console` because that package pulls in Options, Configuration and DI, which the ledger rejects.

### 7.8 Public API quality bars

`TrimMode`/`IsAotCompatible` analyzers on; `PublicApiAnalyzers`; XML docs required; `[RequiresUnreferencedCode]` forbidden in shipped APIs; all JSON overloads take `JsonTypeInfo<T>`.

## 8. Azure Functions → Cloudflare .NET mapping

Audience: Priya (US-DOC-05). **This table is the bridge**: the left column is the Azure Functions (isolated) / Durable Functions name, the right column is the Cloudflare name used by this product. The API is *inspired by* Azure Functions (method attributes, a context object, a `Program.cs` builder, middleware, typed bindings) but has its own Cloudflare identity (DEC-58); "Routes", "Cron Triggers" and "Queue consumers" are Cloudflare product vocabulary. A port needs attribute, type-name and namespace changes plus body edits; the porting analyzer `CFW0018` (US-GEN-06) automates the renames. This table is also the source of the migration guide.

| Azure Functions (isolated) / Durable | Cloudflare .NET | Notes / differences |
| --- | --- | --- |
| `[Function("Name")]` | `[CloudflareWorker("Name")]` (`CloudflareWorkerAttribute`) | Method attribute naming one handler; the name appears in logs and the manifest. |
| `[HttpTrigger(AuthorizationLevel.Anonymous, "get","post", Route="…")] HttpRequestData req` | `[HttpRoute("GET", "…")] WorkerRequest req` (stack two `[HttpRoute]` attributes for GET and POST) | "Routes" is Cloudflare vocabulary. Method then route, both positional; methods upper-case; no `AuthorizationLevel` (auth via middleware / Cloudflare Access). |
| `HttpRequestData` | `WorkerRequest` | `Method`, `Url`, `Path`, `Query`, `Headers`, `ReadFromJsonAsync(typeInfo)`, `ReadAsStringAsync`, `ReadAsBytesAsync`, `ReadFormAsync`, `CreateResponse`. No cancellation token on the request: use `WorkerContext.CancellationToken`. |
| `HttpResponseData` (`WriteAsJsonAsync`, `WriteStringAsync`) | `WorkerResponse` (`WriteAsJson(value, typeInfo)`, `WriteString`) | JSON needs a `JsonTypeInfo` (source-gen), not reflection. No `…Async` write variants: the body is buffered. |
| Route templates and constraints, e.g. `{id:int?}` | `{id:int?}` with a smaller constraint set | Template syntax is familiar; supported constraints are listed in §7.2. |
| `[TimerTrigger("0 */5 * * * *")]` (6-field NCRONTAB) | `[CronTrigger("*/5 * * * *")]` | "Cron Triggers" is Cloudflare's own term. 5-field Cloudflare cron; analyzer `CFW0004` converts. `RunOnStartup`, `UseMonitor` not available. |
| `[QueueTrigger]` (Azure Storage Queue / Service Bus) | `[QueueConsumer("jobs")]` (Cloudflare Queues) | "Queue consumers" is Cloudflare vocabulary. Batch + explicit ack/retry; no poison queue by default (`DeadLetterQueue`). |
| `[BlobTrigger]`, Event Hub, Cosmos triggers | — | Not supported. R2 event notifications via Queues is the pattern. |
| `[BlobInput]` / `[BlobOutput]` | `R2Bucket` on `Env` | No declarative input bindings; use `Env`. |
| `[QueueOutput]` on return | `[QueueOutput]` on a return POCO property (Should) or `Env.Jobs.SendAsync` | Same attribute name, Cloudflare Queue semantics. |
| Ported code using `[Function]`, `[HttpTrigger]`, `[QueueTrigger]`, `[TimerTrigger]`, `FunctionContext`, `HttpRequestData`, `HttpResponseData`, `FunctionsApplication` | `CFW0018` porting analyzer + code fix | Flags the Azure names and renames them (US-GEN-06, Should); `[TimerTrigger]` is also converted to a 5-field `[CronTrigger]`. |
| `FunctionContext` | `WorkerContext` | `Items`, `InvocationId`, `Handler` (was `FunctionDefinition`), `CancellationToken`, `GetLogger`, `Env` (generated extension property over `EnvBase`), `Request`. `BindingContext` absent. |
| `host.json`, `local.settings.json` | `cloudflare.config.ts`, `.dev.vars`, generated fragment | No host.json; limits via `limits.cpuMs`. |
| `Program.cs` `FunctionsApplication.CreateBuilder` | `WorkerApplication.CreateBuilder` (`WorkerApplicationBuilder`) | `Services` are compile-time analysed; no `IServiceCollection`/`IConfiguration`. |
| `UseMiddleware<T>()`, `UseWhen` | `UseMiddleware<T>()`, `UseWhen<T>(predicate)` on `WorkerApplicationBuilder` | Method names kept deliberately as familiar vocabulary; middleware shape is `IWorkerMiddleware.InvokeAsync(WorkerContext, WorkerDelegate next)`. |
| `ILogger<T>` (MEL) | own `ILogger<T>` (+ optional MEL adapter) | Structured JSON to console. |
| App settings / `Environment.GetEnvironmentVariable` | `[Var]`, `[Secret]` on `Env` | No process environment. |
| Durable `[DurableClient] DurableTaskClient` | `Env.Orders` (`WorkflowBinding`) | `ScheduleNewOrchestrationInstanceAsync` → `CreateAsync`; `RaiseEventAsync` → `SendEventAsync`; `GetInstanceAsync` → `GetAsync(id).StatusAsync()`; `TerminateInstanceAsync` → `TerminateAsync`. |
| `[OrchestrationTrigger] TaskOrchestrationContext ctx` | `Workflow<TIn,TOut>.RunAsync(evt, step)` | **Semantics differ:** Durable replays by *history position*; Workflows memoise by *step name* and re-run `run()` after hibernation. Names must be unique, constant, and stable across deploys. |
| `ctx.CallActivityAsync<T>("Name", input, options)` | `step.DoAsync("name", body, config)` | Activities are inline lambdas in the same Workflow, not separate triggers. (Façade in Could.) |
| `TaskOptions.FromRetryPolicy(new RetryPolicy(max, first, backoff))` | `StepConfig.Retries = new RetryPolicy(Limit, Delay, Backoff)` | `Backoff` enum instead of coefficient; no `MaxRetryInterval`/`RetryTimeout`/`Handle` predicate — throw `NonRetryableException` instead. |
| `ctx.CreateTimer(fireAt)` | `step.SleepAsync`/`SleepUntilAsync` | Name required. |
| `ctx.WaitForExternalEvent<T>(name, timeout)` | `step.WaitForEventAsync<T>(name, type, timeout)` | Event type string; timeout throws. |
| `ctx.CurrentUtcDateTime`, `ctx.NewGuid()` | `DoAsync` returning `DateTimeOffset.UtcNow` / `Guid.NewGuid()` (use `evt.Timestamp` for start time) | Analyzer flags direct use. |
| `ctx.CallSubOrchestratorAsync` | `Env.Other.CreateAsync(...)` inside a step + wait via event | No native sub-orchestration. |
| Fan-out/fan-in `Task.WhenAll(activities)` | `Task.WhenAll(step.DoAsync(...), step.DoAsync(...))` | Supported by platform (parallel steps, names unique) — verified in S2 tests. |
| `ctx.ContinueAsNew` | create new instance from a final step | No eternal orchestrations; step-count limits apply. |
| `IsReplaying`, replay-safe logger | not needed | Logging outside steps may repeat on re-run; log inside steps or use `step`-scoped logging. |
| `TaskFailedException` | `WorkflowException`/original exception type name in status | Error name/message preserved, stack trimmed. |
| Entities `TaskEntity<TState>`, `[EntityTrigger]` | `[DurableObject] DurableObject<TState>` (stateful variant; state exposed as `Data`) or a plain `DurableObject` | **Differences:** DO RPC methods return values directly (entities signal and `CallEntityAsync` returns result only when called from orchestration); no signal queue — calls are serialised by the DO input gate; state persisted after each public call; `EntityInstanceId(name,key)` → `GetByName(key)` per class; no entity locking (`LockEntitiesAsync`) — use a coordinating DO. |
| Durable Task Scheduler / storage providers | Cloudflare platform | Nothing to configure. |
| `[Function]` source generation (`Azure.Functions.Sdk`) | `Cloudflare.Workers.Sdk` + Generators | The SDK differs: `<Project Sdk="Cloudflare.Workers.Sdk">`. |
| Application Insights | `console` JSON → Workers Logs / Logpush; Analytics Engine (Could) | |
| Deployment (`func azure functionapp publish`) | `dotnet publish` + `cf deploy` | §10. |

---

## 9. Tooling: SDK, generators, analyzers, templates, VS Code assets

### 9.1 `Cloudflare.Workers.Sdk` (US-SDK-01…09, US-RT-02/03/06)

Usage and pin:

```xml
<!-- global.json -->
{ "sdk": { "version": "11.0.100", "rollForward": "latestFeature" },
  "msbuild-sdks": { "Cloudflare.Workers.Sdk": "1.0.0" },
  "test": { "runner": "Microsoft.Testing.Platform" } }

<!-- Orders.Worker.csproj -->
<Project Sdk="Cloudflare.Workers.Sdk">
  <PropertyGroup>
    <TargetFramework>net11.0</TargetFramework>
    <RootNamespace>Orders</RootNamespace>
    <CloudflareSizeBudgetKB>9216</CloudflareSizeBudgetKB>
  </PropertyGroup>
</Project>
```

The SDK's `Sdk.props` imports `Microsoft.NET.Sdk.WebAssembly` (the SDK used by `dotnet new wasmbrowser`; `blazorwebworker` uses `Microsoft.NET.Sdk.Razor`, so it is **not** a model for this SDK; sources: [browser.0.csproj](https://github.com/dotnet/runtime/blob/main/src/mono/wasm/templates/browser/browser.0.csproj), [Sdk.props](https://github.com/dotnet/sdk/blob/main/src/WasmSdk/Sdk/Sdk.props)) as a *wrapper SDK that imports its props and targets* — an inference proven in S3. The WebAssembly `Sdk.props` sets `RuntimeIdentifier=browser-wasm` when it is empty, so the wrapper must decide the RID *before* the import (DEC-14). `WasmEnableWebcil` defaults to true upstream; this SDK turns it off (DEC-17). The SDK sets the properties below. `Sdk.targets` adds an implicit `PackageReference` to `Cloudflare.Workers` (same version), the target `CloudflarePackageWorker` (after `Publish`), `CloudflareSizeGate`, and `CloudflareGenerateConfig` (after `CoreCompile`).

**Build vs publish (DEC-14, US-SDK-07):** because the stock WebAssembly props force `browser-wasm`, Candidate A pre-sets `RuntimeIdentifier` to the host RID for ordinary builds and the wrapper SDK sets `RuntimeIdentifier=browser-wasm` itself when `_IsPublishing=true` (or when `CloudflarePublish=true`, fallback A′), so `dotnet build/test` produce a normal net11.0 assembly (the runtime library uses `IHostBridge` fakes, with `OperatingSystem.IsBrowser()` guarding JS-only code) and `dotnet publish` cross-compiles for browser-wasm with the `Microsoft.NET.Runtime.WebAssembly` packs. **S3 result (Settled, DEC-14):** `dotnet publish` sets `_IsPublishing` and works; `dotnet msbuild -t:Publish` does not, so it needs `-p:CloudflarePublish=true` (A′), and the guards **CFW3001–CFW3003** turn the silent wrong-RID output into errors. `PublishRuntimeIdentifier` is ignored only when `RuntimeIdentifier` is a global property; with the RID in the project body it wins under `dotnet publish`, but it is not the mechanism. The wrapper also imports StaticWebAssets props/targets for the host RID, resets `SelfContained`/`PublishTrimmed`, sets `OutputType`/`AllowUnsafeBlocks` unconditionally and detects the nested publish (`_WasmIsPublishing`, `WasmBuildingForNestedPublish`). `--no-build` and `--no-restore` across modes are unsupported (`NETSDK1047`). Candidate B (fallback): the template splits `<Name>.Core` from the thin `<Name>.Worker` Exe. The wrapper SDK pack is **POC-only** (local feed plus `node scripts/pack-sdk.mjs`; bump the version, or clear the NuGet cache, after edits); the S3 canary `scripts/run-all.mjs` runs on every .NET SDK update.

Defaults set by `Sdk.props` (override with the same property in the csproj):

| Property | Default | Meaning |
| ---------- | --------- | --------- |
| `UseMonoRuntime` | `true` | DEC-01 |
| `WasmEnableThreads` | `false` | DEC-02 |
| `BlazorWebAssemblyJiterpreter` | `false` | DEC-04 |
| `WasmEnableWebcil` | `false` | DEC-17 |
| `RunAOTCompilation` | `$(CloudflareAot)` (false) | DEC-05 |
| `PublishTrimmed` / `TrimMode` | `true` / `full` | §5.3 |
| `InvariantGlobalization`, `InvariantTimezone` | `true` | `InvariantGlobalization=true` **forces the native relink** (DEC-48); `false` ships one ICU shard as `.bin` and allows the prebuilt runtime (`WasmBuildNative=false`) at +2.3 MB raw |
| `UseSystemResourceKeys` | `true` | |
| `EventSourceSupport`, `DebuggerSupport`, `MetadataUpdaterSupport`, `NullabilityInfoContextSupport` | `false` | feature switches |
| `WasmBuildNative` | `true` (required by `InvariantGlobalization=true`; the prebuilt runtime is used only when it is `false` together with `InvariantGlobalization=false`) | the `wasm-tools` workload is a documented template prerequisite (`CFW2003` if missing) |
| `WasmBundlerFriendlyBootConfig` | `true` | inlinable boot config |
| `GenerateDocumentationFile` | `true` | CS1591 helps authors of libraries; off for apps by default via `NoWarn` |
| `Nullable`, `ImplicitUsings`, `LangVersion` | `enable`, `enable`, `latest` | |
| `EnableTrimAnalyzer`, `EnableAotAnalyzer` | `true` | CI also enforces warnings-as-errors for IL2xxx/IL3xxx |

Public `Cloudflare*` properties:

| Property | Default | Description |
| ---------- | --------- | ------------- |
| `CloudflareWorkerDir` | `$(MSBuildProjectDirectory)/bin/worker` | Output folder of packaging. The generated fragment's `entrypoint` is derived from it (relative path from the project root + `/worker.mjs`). |
| `CloudflareAot` | `false` | Opt-in AOT (`RunAOTCompilation=true`, DEC-66); requires `wasm-tools`; +4–6 MiB upload (inside the 32 MiB budget; one startup gate for both modes, §5.2). |
| `CloudflareAotHint` | `true` | Emit the informational hint `CFW2012` when AOT is off and the project uses STJ source generation. Set `false` (or `NoWarn=CFW2012`) to silence it. |
| `CloudflareSizeBudgetKB` | `32768` (32 MiB = 50 % of the documented 64 MiB limit; templates may set a tighter number) | Total uncompressed budget (`CFW2001`). Size discipline is also enforced by the dependency ledger (MT-LEDGER). |
| `CloudflareSizeBudgetMode` | `Error` | `Error`, `Warning`, `Off`. |
| `CloudflareAssetBudgets` | empty | `name=KB;name=KB` per-assembly caps. |
| `CloudflareSizeBaseline` | empty | Path to baseline `size-report.json` for diff. |
| `CloudflareRunCheck` | `false` | Run `cf workers check` after publish for local profiling/trends; findings are warnings only (DEC-34). |
| `CloudflareStartupBudgetMs` | `500` (50 % of the documented 1 s; **one value for JIT and AOT**; DEC-37) | Per-project hard budget compared against `startup_time_ms` from `cf workers versions get` or the `Worker Startup Time: N ms` line (DEC-34, S5). |
| `CloudflareHeapInitialMB` | unset (default 32 MiB); allowed 1–64 | Maps to `EmccInitialHeapSize` (bytes; multiple of 16384; `-s INITIAL_MEMORY`), a link-time flag effective because the default build relinks (DEC-48); only shifts the first growth step. 128 MiB instantiates, 160 MiB and above kill the isolate (S8). |
| `CloudflareGcNurseryMB` | `2` | `MONO_GC_PARAMS` `nursery-size` (DEC-67); the only effective GC key. |
| `CloudflareGcSoftLimitMB` | unset | `soft-heap-limit`: no measurable benefit, extra major GCs; opt-in only. |
| `CloudflareGcMaxHeapMB` | unset (opt-in) | `max-heap-size`: managed MB, not linear; catchable `OutOfMemoryException` for arrays, **fatal abort** for small objects. Not a safety net. |
| `CloudflareHeapMaxMB` | unset (opt-in) | `EmccMaximumHeapSize` (link-time, default 2 GB). Documented as "turns exhaustion into a dead runtime, not an OOM" (DEC-67, DEC-68). |
| `CloudflareLockTimeoutMs` | `30000` | A waiter on the per-isolate call lock gives up after this long: 503 `X-CFW-Reason: lock-timeout` (DEC-69). |
| `CloudflareHoldTimeoutMs` | `60000` (default **not measured**; S10 tested 30 s) | A lock holder's **active managed time** longer than this (time parked on a `step.*` or outbound platform call is excluded, DEC-73) makes the runtime suspect: 503 `runtime-suspect`, fail-fast, isolate recycle (DEC-69, DEC-68). Kept above the lock timeout so waiters give up with 503 first. A legitimate call longer than this, with a waiter queued, recycles the isolate and fails in-flight bystanders: raise it for long async calls. |
| `CloudflareMaxOutboundParkMs` | `30000` | Cap on parked time during an **outbound** call (DO stub RPC/`fetch`; DEC-73, IMP-55). Past the cap the parked time counts as active again (hold timeout, suspect, recycle); lending still works. **Workflow `step.*` parks are uncapped.** Becomes `host-config.generated.mjs`. |
| `CloudflareAllowUntestedRuntime` | `false` | Allow a runtime pack whose `major.minor` is not in the tested list (`CFW2008` becomes a warning; patch counts are not asserted; post-conditions stay fatal). Use only to try a preview; the CI canary must pass before it is a supported target. |
| `CloudflareMaxBodyBytes` | `4194304` | Buffered body cap. |
| `CloudflareDetailedErrors` | `false` | Include exception detail in 500 responses (never in Production mode). |
| `CloudflareConfigFragmentPath` | `cloudflare.dotnet.ts` | Generated fragment path (project root; DEC-07). |
| `CloudflareVerifyGeneratedConfig` | `false` locally; `true` when `ContinuousIntegrationBuild=true` or env `CI=true` | Regenerate the fragment into `obj/` and fail with `CFW2009` if it differs from the committed file (DEC-38). |
| `CloudflareGenerateWranglerJsonc` | `false` | Could (US-SDK-09). |
| `CloudflareDeploy` | `false` | Could (US-DEP-06): run `cf deploy` after publish. |
| `CloudflareFastPublish` | `true` for Debug | Inner loop: `TrimMode=partial`, no budget gate. |
| `CloudflareHostVersion` | read-only | Version of embedded `host.mjs`. |
| `CloudflarePublish` | `false` | Fallback A′ (DEC-14): explicit `-p:CloudflarePublish=true` makes the SDK set `RuntimeIdentifier=browser-wasm`; passed by the template's publish profile and the docs when `_IsPublishing` is not set (a VS Publish profile in 03, or `dotnet msbuild -t:Publish` if it does not set it). |

Packaging target steps (`CloudflarePackageWorker`). **Implementation (DEC-76):** each step is an MSBuild `Exec` of a Node `.mjs` tool shipped in the SDK package under `tools/`: **`cfw-stage.mjs`** (copy, patch P1–P6/P5b/B1, post-conditions, A1–A9, `.bin` rename, `boot.generated.mjs`), **`cfw-scan.mjs`** (CLI `<paths…> [--json] [--allow-file <f>] [--runtime <version>]`; allow-list `tools/data/scan-allow.<version>.json`; **when `--runtime` is absent it takes the tested runtime from `bin/worker/dotnet/stage-manifest.json` in the working directory**), **`cfw-config.mjs`** (reads the manifest file, writes `cloudflare.dotnet.ts` and `worker.mjs`), **`cfw-report.mjs`** (size report and budget gate `CFW2001`), **`cfw-stamp.mjs`** (writes `build-info.generated.mjs`; `--check` mode, wrapped by `verify-stamp.mjs`) and **`tools/data/tested-runtimes.json`** (patch and assertion counts per tested version: the `CFW2008` list). MSBuild targets: **`CloudflareGenerateConfig`** (after `CoreCompile`), **`CloudflarePackageWorker`** (after `Publish`) and **`CloudflareSizeGate`**. The tools are hardened ports of `spikes/S1/scripts/{patches,stage}.mjs`, the S11 adapted patterns, post-conditions and lint, S10 assert and stamp, and `spikes/shared/cli/cfw-scan.mjs`). Targets pass inputs on the command line (publish directory, runtime-pack directory, manifest file, output directory) and fail on the exit code; tools print `file(line): error CFWxxxx: …` in the canonical MSBuild format so MSBuild surfaces them. There is **no C# task assembly in the POC**. The SDK sets `EmitCompilerGeneratedFiles=true` and `CompilerGeneratedFilesOutputPath=$(IntermediateOutputPath)generated`; `cfw-config.mjs` reads the manifest from the generated C# file (§9.2) and writes `cloudflare.dotnet.ts` and `worker.mjs` **after `CoreCompile` on every build** (target `CloudflareGenerateConfig`); the staging, scan, report and stamp tools run after `publish` (`CloudflarePackageWorker`, `CloudflareSizeGate`). **Node missing:** a plain `dotnet build` or `dotnet test` without Node raises **`CFW2007` as a warning** and does not regenerate `cloudflare.dotnet.ts` (CI's `CFW2009` catches a stale file); at **publish** it is an **error**.

1. Take the .NET publish output (`_framework` layout).
2. Copy the relinked `dotnet.native.wasm` and the loader/runtime/glue JS; **apply the loader patch set P1–P6, P5b + B1 and check the scheduler assertions A1–A9 (DEC-64), each asserting its exact match count for the tested runtime version (`CFW2011` on failure), then the post-conditions**; pre-check the runtime-pack version against the tested list (`CFW2008`); run the strict `cfw-scan` with the reviewed allow-list on the **output folder** (the Wrangler-bundle scan cannot run inside `dotnet publish`: it is `cfw-scan` run on `.cloudflare/output` (no `--bundle` flag) as a step after `cf build` in the template `predeploy` script and in CI, §9.5, §10.4).
3. Rename assemblies to `.bin` (DEC-29); drop symbols and `.map` files and ICU data (unless `InvariantGlobalization=false`, then one shard as `.bin`); generate `boot.generated.mjs` (import list + boot config with `buffer` assets, B1).
4. Generate `worker.mjs` from `host/worker.template.mjs` and the manifest (§9.2); **copy `host.mjs`, `host-entries.mjs` and `host-imports.mjs` unmodified** (the boot config and import list live in `boot.generated.mjs`, which resolves fingerprinted `dotnet.*` file names, §6.1).
5. Write `size-report.json` (machine-readable; includes **`"aot": true|false`** and the budget set in force, so the mode of a built Worker can be read from the build output), `size-report.md` (human summary used for the CI job summary) and a console table (US-SDK-05) to `bin/worker.reports/` (outside the Worker folder).
6. Run budget gate: compare uncompressed bytes (sum of files in Worker folder) and per-asset caps → `CFW2001` error or warning.
5a. **AOT/interpreter intermediates (IMP-77).** The mode is an input of the publish intermediates: **switching `CloudflareAot` removes the stale publish intermediates** (`wasm`, `linked` and the publish folder when it lies inside the project; target `_CloudflareIsolateAotIntermediates`, publish only, before `_CheckForInvalidConfigurationAndPlatform`), because the mode (`aot=<CloudflareAot>;stripil=<WasmStripILAfterAOT>`) is recorded in `obj/<cfg>/<tfm>/cfw-aot-mode.txt`; the same mode touches nothing, so repeated AOT publishes keep the AOT compiler cache. This covers `dotnet publish` with and without `--no-build`, `dotnet msbuild -t:Publish` and incremental builds. `CFW2017` is the backstop.
6a. **Build stamp (DEC-69).** Write `build-info.generated.mjs` (sha256 of the generated host files, build id); the template's npm **`predeploy` script runs `node bin/worker.reports/tools/verify-stamp.mjs`** (the packaging target copies `verify-stamp.mjs` into `bin/worker.reports/tools/` at publish, so no SDK path is needed), and `CloudflareDeploy` and the CI deploy job run the same check; a mismatch aborts the deploy; the host reports the stamp in its lock summary and startup log. **The stamp changes with every commit:** SourceLink puts the commit id in `InformationalVersion`, so a rebuild of identical code gives a different stamp (measured: only the PE checksum, the module version id, the commit hash and the debug-directory checksums differ; no IL byte), and **stamps cannot be compared across commits**; the stamp proves that the Worker folder equals the build it was made from, nothing more.
7. If `CloudflareRunCheck`: run `cf workers check` for local profiling; findings are **trend and warning only** (DEC-34). The hard startup gate uses the deploy/upload-reported `startup_time_ms` (`CFW2002`).
8. If `CloudflareDeploy`: invoke `cf deploy` from the project directory (it bundles through Wrangler) **(verify)**.

Build diagnostics:

| ID | Severity | Meaning |
| ---- | ---------- | --------- |
| `CFW2001` | Error/Warning | Size budget exceeded (total or per asset); the default total is **32 MiB** (50 % of the documented 64 MiB, DEC-37). |
| `CFW2002` | Error/Warning | Deploy/upload-reported `startup_time_ms` exceeds `CloudflareStartupBudgetMs` (error); local `cf workers check` regression vs baseline (warning only).. **Delivered (IMP-78, IMP-79):** `tools/cfw-startup.mjs`, the template's **`postdeploy`** checks the version-reported `startup_time_ms` against the **500 ms** budget (`CloudflareStartupBudgetMs`, via `size-report.json`). |
| `CFW2003` | Error | The **`wasm-tools` workload is missing** while a native relink is required: the default build (`InvariantGlobalization=true`, DEC-48), AOT, or a heap link flag. The message names `dotnet workload install wasm-tools`. |
| `CFW2004` | Error | Forbidden construct detected in output (`eval`, `new Function`, compile-from-bytes, jiterpreter enabled, **a literal Node-builtin `import()` with Node compat off** (`node-builtin-import`, S11)). |
| `CFW2005` | Error | Dependency not in ledger / bundle contains unlisted assembly. |
| `CFW2006` | Error | Version skew between SDK and `Cloudflare.Workers`. |
| `CFW2007` | Warning / **Error** | **Node.js is missing** (the packaging tools are Node `.mjs`, DEC-76). **Warning** for `dotnet build`/`dotnet test` (`cloudflare.dotnet.ts` is not regenerated; `CFW2009` in CI catches staleness); **error at publish**. Also raised as a warning when `cf`/Wrangler prerequisites are missing for an opt-in post-publish step. |
| `CFW2008` | Error/Warning | **Tested runtime-pack version list (S11, DEC-64); the initial list is .NET 11.0.0 (single-thread Mono, relinked).** Untested `major.minor` → **error**, unless `CloudflareAllowUntestedRuntime=true` (then a warning, patch counts are not asserted, post-conditions stay fatal). Untested **servicing release** of a tested `major.minor` → **warning**, allowed only if every patch count equals the newest tested servicing row of that `major.minor` and every post-condition holds. **Residual risk:** matching counts are structural evidence only and n = 1 servicing pair; a release that keeps shapes and counts but changes behaviour is seen only by the CI canary's smoke test, which is not run in user builds (the template CI runs hello after publish). If the canary ever finds such a release, the policy tightens to "untested servicing = error". The patches themselves are guarded by `CFW2011`. |
| `CFW2009` | Error | Committed `cloudflare.dotnet.ts` is stale: regenerated content differs (`CloudflareVerifyGeneratedConfig`; on in CI). Fix: build locally and commit. |
| `CFW2010` | Warning | The user's `cloudflare.config.ts` re-enables Node compat (`nodejs_compat`/`nodejs_compat_v2`) or sets a compat date ≥ 2026-08-04 without `no_nodejs_compat` + `no_nodejs_compat_v2` (DEC-46); the loader would detect Node. **Publish-time heuristic text scan** of `compatibilityDate`/`compatibilityFlags`; **limitation:** it cannot see computed configs (function-form `defineConfig`, spread or imported flags, `mode`-dependent values). **Authoritative check:** the WT-NODECOMPAT CI/test step reads the cf-evaluated config from `.cloudflare/output/v1/config.json` after `cf build` and fails if Node compat is on (compat date ≥ 2026-08-04 without the `no_` flags, or an explicit `nodejs_compat*` flag).. **Delivered (final gate, IMP-79):** `cfw-nodecompat.mjs` (`--scan` at publish: warning from the literal compat date and flags, silent for computed values; with an output folder: the **authoritative error check of the cf-evaluated config**, run by the template's `predeploy` as `npm run nodecompat`); **deviation: `cf build` writes the evaluated flags to `.cloudflare/output/v1/workers/<name>/worker.config.json`, not to `v1/config.json`** (that file only names the producer). Tests MT-NODECOMPAT, WT-NODECOMPAT. |
| `CFW2011` | Error | **Loader patch, post-condition or assertion failed** (DEC-64): patch P1–P6, P5b or B1 did not find its exact expected match count for the tested runtime version in the named runtime-pack file (typically after a runtime upgrade), a post-condition found a forbidden construct, or a scheduler-hook assertion A1–A9 failed. The message names the patch or assertion, the file and the expected/actual counts. The capture lint is a `CFW2011`-class CI error. |
| `CFW2012` | **Info** | **AOT hint (DEC-66):** the project builds with AOT off (`CloudflareAot` unset or `false`) and uses STJ source generation (the project declares a `JsonSerializerContext` with `[JsonSerializable]`). Message: AOT may reduce JSON CPU (S9: 1 MiB deserialise 6–19× faster) at +4–6 MiB upload and +≈ 25 ms Startup Time; see the trade-offs page. **Never a warning or error.** Suppress with `NoWarn=CFW2012` or `CloudflareAotHint=false`; not shown when `CloudflareAot` is set either way. **Delivered (IMP-79):** `AotHintAnalyzer` (Worker projects only); `CloudflareAot` defaults to false in `Sdk.targets` so that `CloudflareAotSpecified` can tell an explicit value; tests MT-AOT-HINT. |
| `CFW2013` | Error | **Manifest file not found:** the generator manifest (`/*cfw-manifest-start*/ … /*cfw-manifest-end*/`) was not found under `$(CompilerGeneratedFilesOutputPath)/<generator assembly>/<generator type>/` although the project references the generator (the generator did not run, or the path changed; DEC-76). |
| `CFW2014` | Error | **Test-hook build refused for deploy:** a build that contains the guarded test-hook module or test-hook regions (DEC-75) must not be deployed. Raised by `verify-stamp` in `predeploy`, by the e2e deploy step, and by `cfw-scan` on a non-test build. |
| `CFW2015` | Error | **Two declared queue names need the same `CFW_QUEUE_<NAME>` variable** (for example `order-events` and `order_events`); the queue overrides of the generated fragment would collide (DX round, IMP-75). |
| `CFW2016` | Error | **Invalid queue override or deployed-name collision**, raised when `cloudflare.config.ts` loads (thrown from `cloudflare.dotnet.ts` in the canonical `file: error CFW2016: …` form): an empty or invalid `CFW_QUEUE_<NAME>` override (a queue name is 1 to 63 letters, digits and dashes, starting and ending with a letter or digit), or two queues that would be deployed under one name (IMP-75). |
| `CFW2017` | Error | **IL-stripped assembly in the wrong bundle (`cfw-stage`, `tools/cfw-il.mjs`; IMP-77):** an **interpreter bundle** contains an assembly whose method bodies are zeroed (what ILStrip leaves; `extern` methods without a body are not counted), or an **AOT bundle** (ILStrip on, i.e. `WasmStripILAfterAOT` not `false`) still has its IL in `System.Private.CoreLib`, `Cloudflare.Workers` or the entry assembly. The message names the assembly; `stage-manifest.json` records `ilStripped` per assembly. A stale AOT intermediate reused by an interpreter publish made the Worker fail to start (platform 503, error 1102) with no gate noticing. |
| `CFW3001` | Error | **Publishing without `RuntimeIdentifier=browser-wasm`** (neither `_IsPublishing` nor `CloudflarePublish` selected it): `dotnet msbuild -t:Publish` would silently emit a host-RID app. Fix: use `dotnet publish` or pass `-p:CloudflarePublish=true` (DEC-14). |
| `CFW3002` | Error | **Publishing with a `RuntimeIdentifier` other than `browser-wasm`** (`dotnet publish -r osx-arm64`, or a RID in the project body). |
| `CFW3003` | Error | **`RuntimeIdentifier=browser-wasm` outside a publish** (build or test with the browser RID: host tests cannot reference the output). |

### 9.2 Generators (US-GEN-01, US-GEN-04)

`Cloudflare.Workers.Generators` (netstandard2.0, `IIncrementalGenerator`, no dependencies other than Roslyn, deterministic output, no file I/O, no network). Pipelines (each keyed on syntax providers with attribute filters via `ForAttributeWithMetadataName` for incrementality):

| Generator | Input | Output |
| ----------- | ------- | -------- |
| `HandlerGenerator` | `[CloudflareWorker]` methods | `Dispatcher` (registered with the library through a `[ModuleInitializer]` calling `Entry.Register(...)`, DEC-75; the `Entry` JSExports live in the library, DEC-71), argument binding, route table/router, middleware chain inlining, return handling, output bindings |
| `ProgramGenerator` | `Program.cs` builder calls | `ServiceFactory` with direct construction; startup registration; `CFW0010` diagnostics |
| `EnvGenerator` | `[WorkerEnv]` partial class | `: WorkerEnv` base, partial property implementations, `Env.Create(envHandle)`, binding metadata, the `WorkerContext.Env` extension property (DEC-72) |
| `D1RowGenerator` | `[D1Row]` types | `IRowMapper<T>` implementations |
| `DurableObjectGenerator` | `[DurableObject]` classes | Dispatch table (method IDs, argument deserialisation, result serialisation), **extension methods on `DurableObjectStub<T>`** (one per RPC method; no per-DO stub type), `CreateObject` factory |
| `WorkflowGenerator` | `[Workflow]` classes | Run dispatch, JSON/type registration for the generic `WorkflowBinding` client (instance methods only, so no extension methods or name clashes), event types |
| `JsonContextGenerator` | the user's `JsonSerializerContext` classes and every `ReadFromJsonAsync<T>()` / `WriteAsJson<T>()` call | parameterless extensions (`Cloudflare.Workers.Generated.WorkerJsonExtensions`) that look the type info up through the context's `IJsonTypeInfoResolver`; `CFW0006` for an uncovered type (no generated context: the STJ generator cannot see our output) |
| `ManifestGenerator` | all of the above | a generated C# file `CloudflareManifest.g.cs` whose body is the manifest JSON between `/*cfw-manifest-start*/` and `/*cfw-manifest-end*/` (generators cannot write files; DEC-76) |

Manifest (read by the Node packaging tool from the generated C# file under `$(IntermediateOutputPath)generated` between the `/*cfw-manifest-start*/` and `/*cfw-manifest-end*/` markers, with `EmitCompilerGeneratedFiles=true`; the file lands under `$(CompilerGeneratedFilesOutputPath)/<generator assembly>/<generator type>/` and the tool searches that folder; *rejected: reading the attribute from IL (fragile)*; not from the trimmed bundle):

```json
{ "version": 1, "worker": "Orders.Worker",
  "http": [{ "name": "Hello", "methods": ["GET"], "route": "hello/{name}", "async": false }],
  "scheduled": [{ "name": "Nightly", "cron": "0 2 * * *", "async": true }],
  "queues": [{ "name": "ProcessJobs", "queue": "jobs", "maxBatchSize": 10, "async": true }],
  "durableObjects": [{ "class": "Counter", "binding": "COUNTERS", "storage": "sqlite",
                       "rpc": [{ "name": "IncrementAsync", "jsName": "incrementAsync", "id": 1, "async": true }],
                       "hasFetch": false, "hasAlarm": true, "hasWebSockets": false }],
  "workflows": [{ "class": "OrderWorkflow", "binding": "ORDERS" }],
  "bindings": [{ "name": "DB", "type": "d1", "database": "app-db" }, { "name": "CACHE", "type": "kv", "namespace": "cache" },
               { "name": "JOBS", "type": "queue", "queue": "jobs" }, { "name": "API_ORIGIN", "type": "var", "default": "https://api.example.com" },
               { "name": "PAYMENTS_API_KEY", "type": "secret" }] }
```

Requirements on generated code: reflection-free; `[DynamicallyAccessedMembers]` not needed; `partial` only; stable ordering (sorted by metadata name); `#nullable enable`; `// <auto-generated/>`; hint names stable; no timestamps. Snapshot-tested (§14.3).

**Generated file layout** (in a user's project after build/publish):

```
src/Orders.Worker/
  cloudflare.config.ts                    # user-owned (template), imports and spreads the generated fragment
  cloudflare.dotnet.ts                    # GENERATED on every build (DEC-07); COMMITTED; deterministic; stale copy fails CI (CFW2009)
  package.json  tsconfig.json (includes cloudflare.dotnet.ts)  .dev.vars.example  .gitignore
  Migrations/0001_init.sql
  .cloudflare/                            # cf-owned; the SDK writes nothing here
    types/index.d.ts                      # written by `cf workers types` (optional)
    output/v1/                            # written by `cf build` (git-ignored)
  obj/…/generated/*.g.cs                  # Roslyn generated sources (EmitCompilerGeneratedFiles=true; includes CloudflareManifest.g.cs)
  bin/worker/                             # publish output (git-ignored); layout as staged by S1
    worker.mjs  host.mjs  build-info.generated.mjs
    dotnet/
      dotnet.js  dotnet.runtime.js  dotnet.native.js  dotnet.native.wasm
      boot.generated.mjs  stage-manifest.json
      managed/*.bin                       # assemblies as Data modules (DEC-29)
  bin/worker.reports/size-report.json  size-report.md  startup-check.json
  bin/worker.reports/tools/verify-stamp.mjs  cfw-scan.mjs          # copied by publish; used by the npm predeploy script (DEC-76)
```

`cloudflare.dotnet.ts` (illustrative; **shape from `spikes/S5/cloudflare.dotnet.ts`, DEC-78**: it exports **functions of the worker name**; shapes follow the [cloudflare-config](https://developers.cloudflare.com/cf/projects/cloudflare-config/) page: `exports.workflow({ name, limits: { steps }, concurrency: { limit }, schedules, defaultRetention, jurisdiction })` — `name` is required —, `bindings.workflow({ name, worker, exportName })`, `bindings.durableObject({ worker, exportName })` — **`worker` is required in cf 1.0.0-rc.5 and always passed**). The `entrypoint` is **derived from `CloudflareWorkerDir`** (relative path from the project root + `/worker.mjs`), so changing the property keeps the fragment correct:

```ts
// <auto-generated by Cloudflare.Workers.Sdk — do not edit>
import { bindings, exports, triggers } from "cf/config";

export const generated = {
  entrypoint: "./bin/worker/worker.mjs",
  env: (worker: string) => ({
    DB: bindings.d1({ name: "app-db" }),
    CACHE: bindings.kv(),                  // cf 1.0.0-rc.5: a KV binding takes no name (only `id`); the namespace title stays in the manifest only
    JOBS: bindings.queue({ name: queueName("jobs") }),        // CFW_QUEUE_JOBS overrides the deployed name (DX round)
    CFW_QUEUES: bindings.text(JSON.stringify({ [queueName("jobs")]: "jobs" })),   // deployed name → declared name, read by the host `queue` entry
    API_ORIGIN: bindings.text("https://api.example.com"),
    PAYMENTS_API_KEY: bindings.secret(),
    COUNTERS: bindings.durableObject({ worker, exportName: "Counter" }),
    ORDERS: bindings.workflow({ name: `${worker}-order-workflow`, worker, exportName: "OrderWorkflow" }),
  }),
  exports: (worker: string) => ({
    Counter: exports.durableObject({ storage: "sqlite" }),
    OrderWorkflow: exports.workflow({ name: `${worker}-order-workflow` }),        // name is required; account-unique, so derived from the worker name
  }),
  triggers: (_worker: string) => [
    triggers.scheduled({ schedule: "0 2 * * *" }),
    triggers.queue({ name: queueName("jobs") }),
  ],
};
```

**Queue names per environment (DX round, IMP-74; design as landing).** A consumer is dispatched by the name it was **declared** with, so a config-only rename would lose it. The generated fragment therefore has **`queueName(declared)`**, which reads **`CFW_QUEUE_<NAME>`** (`<NAME>` = the declared name upper-cased with `-` replaced by `_`) and returns the override or the declared name; it is used for a producer binding, a consumer trigger and a dead-letter queue, and the fragment passes a **`CFW_QUEUES` map (deployed name → declared name)** to the host, whose `queue` entry matches `batch.queue` to the handler by the **declared** name and passes the declared name to managed code. **Validation (IMP-75):** **`CFW2015`** (build, error): two declared queue names need the same `CFW_QUEUE_<NAME>` variable (`order-events` and `order_events`); **`CFW2016`** (thrown when `cloudflare.config.ts` loads, in the canonical `file: error CFW2016: …` form): an empty or invalid override (a queue name is 1 to 63 letters, digits and dashes, starting and ending with a letter or digit) or two queues that would be deployed under one name (both overridden, or one onto the other's name); the host map `CFW_QUEUES` is built by a function that throws instead of collapsing an entry. Related variables: `CFW_QUEUE_<NAME>`, `CFW_QUEUES` (generated), `CFW_D1_ID` / `CFW_D1_NAME` (choose the deployed D1 binding; with neither set the config binds the pinned local id) and `CFW_WORKER_HOST` (adds a custom domain only). The prefix `CFW_` and the name `CFW_QUEUES` are reserved (`CFW0009`).

Renamed tombstones keep `storage` where the platform needs it (`state: "renamed"` entries, DEC-47). User-owned `cloudflare.config.ts` (US-ENV-04), following `spikes/S5/cloudflare.config.ts`:

```ts
import { defineConfig } from "cf/config";
import { generated } from "./cloudflare.dotnet.ts";      // explicit .ts extension, as in cf docs; resolution by cf's loader proven in S5

const NAME = "orders";

export default defineConfig({
  worker: {
    name: NAME,
    compatibilityDate: "2026-11-17",          // pinned by template (the date every spike tested); must be ≥ 2026-11-17 (request.signal, module registry; DEC-46/49)
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],   // keeps the .NET loader on the shell path (S1)
    entrypoint: generated.entrypoint,
    env: { ...generated.env(NAME) },
    exports: { ...generated.exports(NAME) },
    triggers: [...generated.triggers(NAME)],
    limits: { cpuMs: 30000 },                  // Paid plan
    observability: { enabled: true },
  },
});
```

No secret *values* are written anywhere (US-SEC-01); `bindings.secret()` is a declaration only.

To pin an existing D1 database (DEC-32) the user overrides in the hand-written file: `env: { ...generated.env(NAME), DB: bindings.d1({ name: "app-db", id: "<database-id>" }) }`. When an ID is set, `cf deploy` does not auto-provision it.

**Confirmed (S5):** the relative `.ts` import of the fragment resolves under `cf build`, `cf dev`, `cf deploy` and `cf workers versions create`. `cf` emits **Build Output v1** (`.cloudflare/output/v1/config.json` plus `workers/default/worker.config.json`), **not** a `wrangler.config.ts`; the SDK supplies no module rules or build settings (DEC-29, DEC-06). A user-written `wrangler.config.ts` is honoured, with camelCase keys via `defineWranglerConfig`. The generated entry module exports **only classes and handlers** (DEC-47). `bindings.durableObject` requires `worker` in cf 1.0.0-rc.5.

### 9.3 Test-project and inner loop

- `dotnet test` runs on CoreCLR desktop; `Cloudflare.Workers.Testing` supplies `TestHostBridge : IHostBridge` (§14.2).
- Inner loop: F5 / `dotnet watch`: build → `dotnet publish -c Debug -p:CloudflareFastPublish=true` → `cf dev`. `cf dev` serves the output folder through Wrangler; rebuild on publish **(verify watch behaviour)**.

### 9.4 Analyzers and code fixes (US-GEN-02, US-GEN-03, US-WF-07)

| ID | Title | Severity (default) | Code fix | Stories | Scope |
| ---- | ------- | ------------------- | ---------- | --------- | --- |
| `CFW0001` | A `[CloudflareWorker]` handler must have exactly one trigger parameter (`[HttpRoute]` — one or more —, `[CronTrigger]` or `[QueueConsumer]`) | Error | Add `[HttpRoute]` | HTTP-01 | everywhere (attribute-driven) |
| `CFW0002` | Non-deterministic API used in workflow outside a step (`DateTime.Now/UtcNow`, `DateTimeOffset.UtcNow`, `Guid.NewGuid`, `Random`, `Fetch`/`IFetch.FetchAsync`, D1/KV/R2 calls, `Task.Delay`) | Warning | **Wrap in `step.DoAsync` (delivered, P4: `StepWrapCodeFixProvider`; `(await step.DoAsync("<derived-unique-name>", () => Task.FromResult(expr)))` for a storable value, `await step.DoAsync(name, () => call)` for an awaited task; none for `Task.Delay`, `Random` objects, non-async methods)** | WF-07 | everywhere (determinism) |
| `CFW0003` | `[DurableObject]`/`[Workflow]`/`[WorkerEnv]`/`[D1Row]` type must be `partial` and public, non-generic | Error | Make `partial` | DO-01, WF-01 | everywhere (attribute-driven) |
| `CFW0004` | 6-field (NCRONTAB) cron or invalid 5-field expression. **Code fix delivered (US-TRG-01, P2; IMP-49):** the diagnostic points at the cron string literal and carries the fix in its properties; a seconds field of `0`/`00` is removed, and the macros the platform rejects (`@hourly`, `@daily`, `@midnight`, `@weekly` = `0 0 * * SUN`, `@monthly`, `@yearly`, `@annually`, case-insensitive) become their 5-field spelling; other seconds values, `@reboot`/`@every`, a year field and malformed expressions get no fix. The provider lives in `Cloudflare.Workers.CodeFixes`, a second analyzer asset of `Cloudflare.Workers` (no package dependency, never in a Worker's runtime closure) | Error | Convert to 5-field (delivered) | TRG-01 | everywhere (attribute-driven) |
| `CFW0005` | Workflow step name not a compile-time constant, or duplicated within the workflow. **Exempt:** `StepName.For(<constant>, <value>)` where `<value>` is a primitive (`int`, `long`, `string`, enum) built only from deterministic sources (workflow input/payload, loop indices over deterministic collections, prior step results); the analyzer treats it as a distinct name per value and still applies `CFW0002` to the value expression | Error | Introduce constant / `StepName.For` | WF-02, WF-07 | everywhere (determinism) |
| `CFW0006` | Type used in JSON/bodies/DO RPC/step results is not covered by a user-declared `JsonSerializerContext`, is an open type parameter, or a reflection `JsonSerializer` overload is used | Error (the **uncovered-type error also fires in class libraries**; only the reflection-`JsonSerializer` part is Worker-only) | Add `[JsonSerializable]` | HTTP-03 | **uncovered-type error: wherever SDK attributes or Workflow code are compiled; reflection-serializer part: Worker projects only** |
| `CFW0007` | Blocking wait on a Task (`.Result`, `.Wait()`, `GetAwaiter().GetResult()`, `Thread.Sleep`) — deadlocks the single-threaded runtime | Error | Convert to `await` | DO-12 | Worker projects only |
| `CFW0008` | Trim-unsafe reflection or dynamic code (`Type.GetType`, `Activator.CreateInstance`, `Expression.Compile`, `Reflection.Emit`) | Warning | — | GEN-04 | Worker projects only |
| `CFW0009` | Env binding name invalid, duplicate or **reserved (`CFW_QUEUES` and any name starting with `CFW_`: the host and the generated fragment own that prefix)** (after UPPER_SNAKE conversion or `Name =` override, DEC-30), `[WorkerEnv]` declared more than once, or DO/Workflow binding refers to an undefined type | Error | Rename / add `Name =` | ENV-01 | everywhere (attribute-driven) |
| `CFW0010` | Unresolvable or unsupported service registration (conditional/looped, missing implementation, cyclic) | Error | — | ENV-10 | everywhere (attribute-driven) |
| `CFW0011` | Unsupported type in DO RPC signature (not JSON-serialisable, `ref`/`out`, delegates, `Stream`), or RPC method named like a reserved stub member (`Id`, `FetchAsync`, `ToString`, `Equals`, `GetHashCode`, `GetType`) | Error | — | DO-02 | everywhere (attribute-driven) |
| `CFW0012` | Ambiguous or conflicting HTTP routes (same method + overlapping template) | Error | — | HTTP-02 | everywhere (attribute-driven) |
| `CFW0013` | `TransactionSync<T>` receives an awaitable: an `async` lambda, a method group returning `Task`/`ValueTask`/`Task<T>`/`ValueTask<T>`, or any `T` with `GetAwaiter`. **Delivered (P3, IMP-56); a runtime guard backs it:** `TransactionSync` throws `InvalidOperationException` for such a `T` or result (before the body runs when `T` is statically a task; inside the transaction, so it rolls back, when the result is a task behind `T = object`) | Error | Make sync | DO-05 | everywhere (attribute-driven) |
| `CFW0014` | Mutable static state shared across requests/instances. **No `[ThreadStatic]` exemption** (P5): thread-static state is shared per isolate on single-threaded wasm | Info | — | §3.6 | Worker projects only |
| `CFW0015` | Possible secret literal in source or `[Var]` default (high-entropy string or `key`/`token` name) | Warning | Convert to `[Secret]` | SEC-01 | Worker projects only |
| `CFW0016` | `HttpClient`/`System.Net.Http` or threading APIs used (unsupported in browser-wasm single-thread) | Warning | — | HTTP-07, GEN-04 | Worker projects only |
| `CFW0017` | `decimal` property in a `[D1Row]` type (D1 has no decimal; mapped from REAL; prefer integer cents) | Info | Change to `long …Cents` | D1-02 | everywhere (attribute-driven) |
| `CFW0018` | **Porting from Azure Functions (delivered, P5, IMP-66: `PortingAnalyzer` plus the rename fix; the argument conversions are deferred, §20.4):** Azure name `[Function]`, `[HttpTrigger]`, `[QueueTrigger]`, `[TimerTrigger]`, `FunctionContext`, `HttpRequestData`, `HttpResponseData` or `FunctionsApplication` found; message: "`X` is an Azure Functions name; the Cloudflare name is `Y`". Syntax-only (matches unresolved identifiers, so it works without Azure packages); `[TimerTrigger]` cron is converted when the seconds field is `0`, otherwise `CFW0004` follows | Warning | Convert to Cloudflare names (fix-all per file/project): `[Function("N")]`→`[CloudflareWorker("N")]`; `[HttpTrigger(AuthorizationLevel.X, "get","post", Route="r")]`→ stacked `[HttpRoute("GET","r")] [HttpRoute("POST","r")]`; types renamed | GEN-06 | Worker projects only |
| `CFW0019` | **Unawaited step:** a `step.*` task is dropped by an expression statement or a discard in `RunAsync` (P4, US-WF-07, IMP-65) | Warning | — | WF-07 | everywhere (determinism) |
| `CFW0020` | **Step body mutates captured state:** a step body assigns a captured local or parameter of the run, or a field or property of the run (a replay would not repeat the mutation; P4, US-WF-07, IMP-65) | Warning | — | WF-07 | everywhere (determinism) |
| `CFW0021` | **Info:** SDK attributes (for example `[CloudflareWorker]`, `[WorkerEnv]`) appear in a project **without `CloudflareWorkerProject=true`**; the message tells the author how to opt in (use `Cloudflare.Workers.Sdk`, or set `<CloudflareWorkerProject>true</CloudflareWorkerProject>` in a project that only references the runtime). Never a warning or error | Info | — | US-GEN-02 | everywhere SDK attributes are compiled |
| `CFW0090` | **Internal generator diagnostic:** route or argument binding error (for example a route parameter without a matching method parameter, or a parameter type that cannot be bound); reported by the generator, not by an analyzer | Error | — | HTTP-01 | everywhere (attribute-driven) |

**Status (P5, IMP-66; `docs/dev/analyzers-status.md`):** all of **CFW0001–CFW0017, CFW0019, CFW0020 and CFW0090 are delivered** (CFW0007, 0008, 0014, 0015, 0016 in `CoreAnalyzer`, severities as above; CFW0018 `PortingAnalyzer` with its rename fix); **no Must is deferred**. The code fixes that remain are Should-level (§20.4).

**Scoping (DX round, F-14, IMP-74; design as landing):** `Cloudflare.Workers.Sdk` sets **`CloudflareWorkerProject=true`** and exposes it through a **`CompilerVisibleProperty`** (`build_property.CloudflareWorkerProject`); `Cloudflare.Workers` ships the same item in `build`/`buildTransitive` for a project that sets the property itself. **Worker-only rules** (CFW0007, 0008, 0014, 0015, 0016, 0018 and the reflection-serializer part of CFW0006) **report only in Worker projects**, so test projects and class libraries get no Worker rules. **The CFW0006 uncovered-type error and the determinism rules (CFW0002, 0005, 0019, 0020) fire wherever SDK attributes or Workflow code are compiled** (a workflow's `RunAsync` can sit in a library), as do the attribute-driven generator rules. The new **Info** diagnostic **`CFW0021`** (IMP-75; reported once, naming the property to opt in) fires when SDK attributes appear without the property and says how to opt in. The CFW0015 entropy rule ignores literals with braces, brackets, quotes, a colon or whitespace (structured text). The per-diagnostic scope is in the table (`docs/dev/analyzers-status.md`, "Scope").

Each diagnostic has: helpLink to `docs/diagnostics/CFWxxxx.md`, message format, rationale, example, fix; `.editorconfig` severity configurable. Because `cron` validation needs no library, a 60-line validator checks field counts, ranges, steps and names (Cloudflare 5-field).

### 9.5 Templates and VS Code assets (`Cloudflare.Workers.Templates`; US-DX-02, US-DX-09, US-DX-13…18)

Pack contents under `templates/<name>/.template.config/template.json`:

| Short name | Type | Output |
| ------------ | ------ | -------- |
| `cfworker` | project (solution) | `<Name>.slnx` (derived from `sourceName`), `src/<Name>.Worker`, `tests/<Name>.Tests`, `global.json` (pins the SDK, `msbuild-sdks`, and `"test": { "runner": "Microsoft.Testing.Platform" }` for xUnit v3), README; **`--aot`** sets `<CloudflareAot>true</CloudflareAot>` in the Worker project and the README names the option and the trade-offs page (DEC-66) |
| `cfworker-handler` | item | `Handlers/<Name>.cs`; `--trigger http\|cron\|queue`, `--route` (route parameters become method parameters), `--method`, `--schedule` (5-field), `--queue`, `--namespace` |
| `cfdurableobject` | item | `DurableObjects/<Name>.cs` with an RPC sample; `--binding-name` (default: pluralised class name) also emits `Env.<BindingName>.cs`, a `partial class Env` with `[DurableObjectBinding]`; `--no-binding` skips it |
| `cfworkflow` | item | `Workflows/<Name>.cs` plus input/output records; **`--input-record`, `--output-record`** (not `--input`/`--output`: `--output` is the output folder); emits `Env.<BindingName>.cs` with `[WorkflowBinding]` unless `--no-binding` |
| `cfmigration` | item | `Migrations/NNNN_<name>.sql`; `--seq` (the CLI cannot compute the next number; the README shows `ls Migrations`) |
| `cfbinding` | item | `Env.<Name>.cs`: a `partial class Env` with one attributed partial property; **`--kind d1\|kv\|r2\|queue\|service\|var\|secret`** (not `--type`: `--type` is a reserved `dotnet new` option taken as a template filter), `--name`, `--resource`, `--env-name` (DEC-30 rules), `--namespace`. **`--kind service` generates a real `[ServiceBinding("<worker-name>")]` property** (fetch only; it was comment-only until `747d813`; IMP-72) |
| `cfenv` | item | `Env.cs` skeleton with sample bindings; **`--namespace` is required** (as for `cfbinding`; the item cannot infer the project's root namespace) |

**Built (P5, IMP-68, `src/Cloudflare.Workers.Templates`, `PackageType=Template`, packed to `artifacts/packages`): 7 short names:** `cfworker` (project; options `--durable-objects`, `--workflow`, `--d1`, `--aot`, `--no-tests`, `--test-framework xunit\|mstest`, `--no-vscode`, `--local-feed`, `--sdk-version`, `--compatibility-date`), `cfworker-handler`, `cfdurableobject`, `cfworkflow`, `cfmigration`, `cfbinding`, `cfenv`. The SDK version and the compatibility date (2026-11-17) are stamped into `template.json` at pack time. **Deviations from the earlier text:** the option names above (`--kind`, `--input-record`/`--output-record`); `cfbinding` and `cfenv` need `--namespace` (they cannot infer the project's root namespace; for the DO and workflow items the Env file's namespace is the class namespace without a trailing `Handlers`/`DurableObjects`/`Workflows`, `--env-namespace` overrides it); a queue handler or binding generates its message record and a `JsonSerializerContext` (CFW0006); the project name must be a valid namespace segment (`Orders`, not `my-app`); `nuget.config` points at `./packages` unless `--local-feed` is given; **the template has no run-script post-action any more** (it hung without a terminal): the post-creation message says "run `npm install`" (a print-instructions post action) and the README Quick start says it; **`dotnet new cfworker` must finish non-interactively** (TT check: stdin closed, no TTY, within 60 s; DX round, IMP-74); the generated `cloudflare.dotnet.ts` is the hello variant and the first build regenerates it for the other options.

**Add flow in the POC (DEC-55)** — the "Add Worker / Durable Object / Workflow / D1 migration / Binding" experience is the item templates, run from the project folder (macOS shown; identical on Windows/Linux). `--namespace` takes the project's root namespace (`dotnet new` cannot infer it; the Visual Studio extension passes it automatically, see 03):

```bash
cd src/Orders.Worker
dotnet new cfworker-handler     -n GetOrder  --trigger http --route "orders/{id}" -o Handlers --namespace Orders.Worker.Handlers
dotnet new cfworker-handler     -n Nightly   --trigger cron --schedule "0 2 * * *" -o Handlers --namespace Orders.Worker.Handlers
dotnet new cfdurableobject -n Counter  --binding-name Counters -o DurableObjects --namespace Orders.Worker.DurableObjects
dotnet new cfworkflow     -n OrderWorkflow --input-record OrderInput --output-record OrderResult -o Workflows --namespace Orders.Worker.Workflows
dotnet new cfmigration    -n create_orders --seq 2 -o Migrations
dotnet new cfbinding      --kind d1 --name Db --resource app-db -o . --namespace Orders.Worker
```

Generated files are picked up by SDK-style globbing; `Env.<Name>.cs` files are additional declarations of the one `[WorkerEnv] partial class Env`, so no existing file is edited. After the command, the generators regenerate `cloudflare.dotnet.ts` on build (DEC-38).

template.json essentials: `identity` (`Cloudflare.Workers.Templates.Worker`), `shortName`, `tags: { language: "C#", type: "solution" }`, `classifications: ["Cloud","Cloudflare","Workers","WebAssembly"]`, `sourceName`, symbols (`durableObjects`, `workflow`, `d1`, `vscode` (default true; `--no-vscode`), `testFramework` choice xunit|mstest, `compatibilityDate` generated, ≥ 2026-11-17; flags `no_nodejs_compat`/`no_nodejs_compat_v2` written into `cloudflare.config.ts`), `postActions` (`restore` and a **print-instructions** message "run `npm install`"; **no npm run-script post action**, DX round), `primaryOutputs`.

Project template file set (worker project; names shown for `-n Orders`, all derived from `sourceName`):

```
src/Orders.Worker/
  Orders.Worker.csproj        # <Project Sdk="Cloudflare.Workers.Sdk">
  Program.cs  Env.cs  Handlers/HelloHandlers.cs   # Program.cs does not use System.Console (S1: ships +27 KB raw)
  DurableObjects/Counter.cs   Workflows/OrderWorkflow.cs  Models.cs
  Migrations/0001_init.sql
  cloudflare.config.ts  package.json  tsconfig.json
  cloudflare.dotnet.ts        # initial generated copy shipped by the template; regenerated and committed (DEC-38)
  .dev.vars.example  .gitignore
  .vscode/tasks.json  .vscode/launch.json  .vscode/extensions.json   # POC IDE support (§9.7)
tests/Orders.Tests/…          # xUnit v3 (package `xunit.v3` only: no Microsoft.NET.Test.Sdk, no xunit.runner.visualstudio) + Cloudflare.Workers.Testing
Orders.slnx  global.json      # solution file and MTP runner (DEC-14)
```

`package.json` (pins `"cf": "1.0.0-rc.5"` and `"wrangler": "^4.168.0"`; the **Wrangler-bundle scan and the build-stamp check run in `predeploy`**, DEC-76; the stamp check is the **mandatory user-facing `CFW2014` guard** (it refuses a test-hooks build); **the `deploy` script runs `verify-stamp` itself and `predeploy` is kept, so the guard holds even with `npm --ignore-scripts`**, and `scan` reads the tested runtime version from the Worker folder's stage manifest, `bin/worker/dotnet/stage-manifest.json`, when `--runtime` is absent: the earlier script (`cfw-scan.mjs .cloudflare/output` with no allow list) failed on every clean build, a spec bug found by TT/WT-QUICKSTART, P5, IMP-69):

```json
{ "name": "orders-worker", "private": true, "type": "module",
  "scripts": {
    "build": "dotnet publish -c Release",
    "bundle": "cf build --mode production",
    "scan": "node bin/worker.reports/tools/cfw-scan.mjs .cloudflare/output",
    "dev": "cf dev",
    "predeploy": "npm run build && npm run bundle && npm run scan && node bin/worker.reports/tools/verify-stamp.mjs",
    "deploy": "node bin/worker.reports/tools/verify-stamp.mjs && cf deploy --prebuilt --mode production" },
  "devDependencies": { "cf": "1.0.0-rc.5", "wrangler": "^4.168.0" } }
```

Key rules: template output compiles and passes tests offline except for restore; no network at generation; `README.md` contains the Quick start; Paid-plan note; `compatibilityDate` generated at template build time.

IDE reach: `dotnet new` project and item templates work from the CLI and the VS Code terminal on macOS, Windows and Linux (the POC path). Visual Studio shows project templates after `dotnet new install` but not item templates in *Add New Item*, which is why the VS follow-up needs a VSIX — see [03-vs-spec.md](03-vs-spec.md) §4.

### 9.6 Visual Studio extension (post-POC)

Moved to [03-vs-spec.md](03-vs-spec.md) §4 (design), §5 (spike S4) and §6 (tests); US-DX-01, 03–08, 10, 11 and DEC-44/DEC-57 live there. The VSIX builds on this section's template pack and reuses the generators and SDK unchanged.

### 9.7 VS Code (and Rider) — the POC IDE support (US-DX-09, US-DX-18)

The POC developer experience is **VS Code + the `dotnet new` CLI on macOS** (DEC-55). The `cfworker` project template ships (parameter `--vscode`, default true):

| File | Content |
| ------ | --------- |
| `.vscode/tasks.json` | tasks `build` (`dotnet build`), `test` (`dotnet test`), `publish` (`dotnet publish -c Release`, with `CloudflareFastPublish` in Debug), `cf: dev` (depends on `publish`; runs `cf dev` as a background task), `cf: deploy` (depends on `publish`; `cf deploy`), `cf: d1 migrate (local)` (`cf d1 migrations apply <id> --local`) |
| `.vscode/launch.json` | **debugging desktop unit tests** (S3 §5): a `coreclr` *attach* configuration that attaches by **`"processName": "<Name>.Tests"`** (the test-host apphost; the C# extension 2.160.4 `coreclr` attach schema supports it) used with a **background** `test (debug)` task that runs `dotnet run --project <Name>.Tests -- -waitForDebugger` (xUnit v3's flag; the task's `endsPattern` is `Waiting for debugger to be attached`). `dotnet test` is not used: VSTest's `VSTEST_HOST_DEBUG` does not apply to xUnit v3 on Microsoft.Testing.Platform, and `dotnet test` buffers the host's output, so a background `preLaunchTask` would hang. **Why `processName`, not `${command:pickProcess}`:** `dotnet run` creates two processes (the `dotnet run` CLI parent and the test host); the picker listed both, and attaching to the parent loaded symbols but never bound the breakpoint. **Observed by the user (2026-11-26, macOS, candidate A):** no picker, the breakpoint is hit, 5/5 tests pass; the background task is unchanged. Test Explorer lists, runs and debugs the xUnit v3 tests, **provided the template test classes declare a namespace** (a global-namespace class shows a blank tree node). A desktop test that deliberately calls a browser-only `[JSImport]` API to prove it throws raises CA1416; the template suppresses it locally with a `#pragma` and a comment, and under Just My Code the debugger stops at that exception (user-unhandled; expected). The Worker itself runs in workerd under `cf dev` (debugging in workerd is a deferred investigation, §12.8) |
| `.vscode/extensions.json` | `recommendations`: `ms-dotnettools.csharp` (the open-source C# extension is sufficient). The optional C# Dev Kit (`ms-dotnettools.csdevkit`) is noted in a comment/README only |

**Licence caveat (DEC-56):** C# Dev Kit is licensed under Visual Studio Community licence terms (free only for eligible use); the open-source C# extension alone is enough for everything in the POC, so the template recommends only that.

**macOS notes:** `dotnet msbuild` replaces the standalone `msbuild`; arm64 supported; `cf` and Node.js LTS via `npm`/Homebrew.

**Rider (Could, US-DX-18):** `dotnet new` templates appear in the New Solution dialog (confirm during POC testing); no Rider-specific files are shipped.

## 10. Build, publish and deploy with `cf`

Requirements: US-DEP-01…07, US-DX-09. All `cf` facts verified 2026-11-25 against [cf docs](https://developers.cloudflare.com/cf/) (CLI is a **1.0 release candidate**). Anything not in those pages is labelled **(verify against cf 1.0 GA)**.

### 10.1 Prerequisites

| Requirement | Notes |
| ------------- | ------- |
| .NET 11 SDK | `dotnet --version` ≥ 11.0.100 (global.json pins feature band). **Toolchain pins for the POC:** .NET SDK 11.0.100, runtime pack 11.0.0 (the tested list, `CFW2008`), workerd 1.20261123.1 (local `cf dev`), Node 26, `cf` 1.0.0-rc.5, Wrangler ^4.168.0. |
| Node.js LTS (the POC machine runs Node 26) | Required by `cf` **and by the SDK's Node packaging tools (DEC-76; missing Node is `CFW2007`, an error)**; Bun unsupported for config loading. |
| `cf` CLI | `npm install --global cf` (binary alias `cloudflare`). |
| Local package feed (POC) | `nuget.config` points at `artifacts/packages`; `dotnet new install` of the templates `.nupkg` from the local folder; (DEC-40, DEC-55; the VSIX follow-up is in 03). |
| Cloudflare account on **Workers Paid** | DEC-16. |
| `wasm-tools` workload | **Required (template prerequisite).** The default build relinks the native runtime because `InvariantGlobalization=true` (and AOT and heap link flags need it too): `dotnet workload install wasm-tools`; the SDK reports `CFW2003` if it is missing. Only the ICU path (`InvariantGlobalization=false`, +2.3 MB raw / +0.88 MB gzip) can use the prebuilt runtime. The first publish on a machine took ~24 s, later ones 9–12 s (S1). |
| Wrangler | Listed in project `package.json`; `cf` delegates bundling to it when the Cloudflare Vite plugin is not present. |
| Sign-in | `cf auth login` (interactive); CI uses `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. **Test-account automation (spikes, E2E):** the API token additionally needs **"Access: Service Tokens Write"** (and read) for the shared Access service token (DEC-63). |

### 10.2 Local build and run

```bash
cd src/Orders.Worker
npm install                              # installs cf + wrangler as dev dependencies
dotnet publish -c Release                # SDK writes bin/worker (+ size report; fails on budget breach)
cf dev                                   # local workerd; reads .dev.vars; Local Explorer at /cdn-cgi/local/explorer
                                         # cron locally: GET /cdn-cgi/handler/scheduled?cron=<expr> (there is no clock-driven trigger to wait for)
cf workers check                         # LOCAL only: bundle size + startup timings JSON, CPU profile (trend, not a gate)
cf workers types                         # optional: .cloudflare/types/index.d.ts
```

### 10.3 Deploy

```bash
dotnet publish -c Release
cf deploy                                # builds (through Wrangler), validates, uploads a Worker Version, deploys
# useful options: --dry-run  --message "…"  --tag v1.0.0  --secrets-file <file>  --no-provision  --mode <mode>
```

Notes:

- **Explicit D1 provisioning (recommended for templates and CI, DEC-32).** Create the database once, record its ID in `cloudflare.config.ts` (ID set ⇒ no auto-provision), then apply migrations **before every deploy**:

```bash
cf d1 create --name app-db                                     # once; `cf d1 list` shows the database ID
# copy the printed database ID into cloudflare.config.ts: bindings.d1({ name: "app-db", id: "<id>" })
cf d1 migrations apply <DATABASE_ID> --dir Migrations          # targets REMOTE by default (there is no --remote flag); run before each deploy
cf d1 migrations apply <DATABASE_ID> --dir Migrations --local  # local dev database; STILL takes the database ID, not the name (P2, IMP-28); pin a local id in cloudflare.config.ts
cf d1 raw <DATABASE_ID> --sql "SELECT count(*) FROM orders" --local
cf deploy
```

- **Alternative for quick starts (auto-provision).** Bindings that omit IDs (D1, KV, Queues) are auto-provisioned on first `cf deploy` (disable with `--no-provision`). Then apply migrations and, if code needs the schema at startup, redeploy.  Database IDs are discovered with `cf d1 list`.
- **Secrets:** `cf deploy --secrets-file <file>` where the file is **JSON or `.env`** format ([migrate](https://developers.cloudflare.com/cf/wrangler/migrate/)); `wrangler secret put` maps to `cf workers secrets update` (full flags still unconfirmed — **verify against cf 1.0 GA**). Local development uses `.dev.vars` (git-ignored); `.dev.vars.example` is committed.
- **Delete:** `cf workers delete` (`--force` is required in non-interactive runs; used in E2E teardown).
- **Logs:** `cf observability tail --worker orders`.
- **Previews:** `cf previews deploy`; **versions:** `cf workers versions create` then deploy gradually.
- **Discovery:** `cf cli search "d1"` finds commands.
- **Optional convenience (Could):** `dotnet publish -c Release -p:CloudflareDeploy=true` runs `cf deploy` after packaging.

### 10.4 CI/CD

Split build and deploy to reuse the artifact:

```bash
dotnet publish -c Release                       # produces bin/worker + reports
cf build --mode production                      # writes .cloudflare/output/v1/ (no credentials); records the mode
cf deploy --prebuilt --mode production          # uploads prebuilt output
```

**Mode rule (DEC-31):** with Wrangler-delegated builds, a build records a mode only when `cf build --mode` is passed; if no mode was recorded, `cf deploy --prebuilt` must not pass `--mode`. So the pair above is always used together (see [cf projects](https://developers.cloudflare.com/cf/projects/#deploy-a-prebuilt-build)). ET-CI asserts the recorded mode (`buildContext.mode` in `.cloudflare/output/v1/config.json`). The same file is read by the authoritative Node-compat check (WT-NODECOMPAT, `CFW2010`): after `cf build` CI fails if the cf-evaluated config has Node compat on.

**The YAML below is a user-facing sample for docs, not the project's own CI** (the POC project CI is local, `eng/ci.mjs`, DEC-79; the repo remote is GitLab, where `.gitlab-ci.yml` is an optional example). GitHub Actions sketch (Paid-plan account; secrets stored in repo secrets):

```yaml
name: deploy
on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: ubuntu-latest
    env: { CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN }}", CLOUDFLARE_ACCOUNT_ID: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}" }
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-dotnet@v4
        with: { global-json-file: global.json }
      - uses: actions/setup-node@v4
        with: { node-version: lts/* }
      - run: npm ci
        working-directory: src/Orders.Worker
      - run: dotnet test -c Release
      - run: dotnet publish src/Orders.Worker -c Release -p:ContinuousIntegrationBuild=true   # also enables CloudflareVerifyGeneratedConfig (CFW2009)
      - run: npx cf workers check                # local profile/trend only; not a hard gate (DEC-34)
        working-directory: src/Orders.Worker
      # D1 was created once with `cf d1 create` and its ID recorded in cloudflare.config.ts (DEC-32)
      - run: npx cf d1 migrations apply ${{ vars.D1_DATABASE_ID }} --dir Migrations
        working-directory: src/Orders.Worker
      - run: npx cf build --mode production && node bin/worker.reports/tools/cfw-scan.mjs .cloudflare/output && node bin/worker.reports/tools/verify-stamp.mjs && npx cf deploy --prebuilt --mode production   # the Wrangler-bundle scan and the stamp check run after cf build (DEC-76)
        working-directory: src/Orders.Worker
      - run: cat src/Orders.Worker/bin/worker.reports/size-report.md >> "$GITHUB_STEP_SUMMARY"
```

After deploy, a step reads the deploy/versions-upload output for `startup_time_ms` and fails if it exceeds `CloudflareStartupBudgetMs` (source: `cf workers versions get latest --worker <name>` JSON `startup_time_ms`, or the `Worker Startup Time: N ms` line; S5, DEC-34). Azure Pipelines sample provided in docs. Version pinning of actions to be updated at implementation.

### 10.5 Environments and modes

`cf deploy --mode` and `defineConfig` function form `({ mode, isPreview })` are used for staging/production differences (names, routes, vars). The generated fragment contains only code-derived items; per-environment values live in the user-owned file.

### 10.6 `wrangler.jsonc` fallback (Could)

`CloudflareGenerateWranglerJsonc=true` emits `wrangler.jsonc` with the same bindings/exports/triggers for users who prefer Wrangler directly. `cf dev/build/deploy` ignore it. Marked unsupported for features not expressible there.

## 11. Security, observability, telemetry, accessibility

### 11.1 Secrets

- Declared with `[Secret]`; value held in `Secret` struct, `ToString()` returns `"***"`; `Reveal()` explicit. Never in `JsonSerializer` output (no converter registered), never in logs.
- Generated files (`cloudflare.dotnet.ts` — **committed**, so it is scanned in CI —, manifest, size report, README) never contain secret values; tests grep generated outputs for registered test secrets (US-SEC-01).
- `.dev.vars` is in the template `.gitignore`; `.dev.vars.example` lists names only.
- Analyzer `CFW0015` warns on likely literals.

### 11.2 Supply chain

- **Post-POC:** NuGet packages signed for public feeds (author signing certificate). POC: local feed, unsigned. SBOM (CycloneDX) per release, **reproducible builds** (`ContinuousIntegrationBuild`, deterministic compilation, `SourceLink`).
- `host.mjs` is hand-written ESM (`// @ts-check`) in the SDK package (DEC-77); the build stamp (sha256 of the host files) is verified at deploy (DEC-69, DEC-76).
- Generators perform no network access and no I/O. **The SDK targets perform no network access; the only process they start is the offline Node packaging tool (DEC-76)**, plus explicit opt-in `cf` targets (`CloudflareDeploy`, `CloudflareRunCheck`).
- Dependency scanning: `dotnet list package --vulnerable`, `npm audit` for templates' dev deps; ledger enforcement (§5.5). **Post-POC:** Dependabot (DEC-79).
- The loader patch set (DEC-64) is applied from checksummed upstream files; any mismatch fails (`CFW2011`; the runtime-pack version pre-check is `CFW2008`).

### 11.3 Runtime security

- Request body caps and header size defaults; no `eval`; no `Function`.
- Error responses omit stack traces unless `CloudflareDetailedErrors` and Development mode.
- Cookie helper defaults `HttpOnly; Secure; SameSite=Lax`.

### 11.4 Observability

- Structured JSON logs (§7.7), including `invocation`, `handler`, `request id` (`cf-ray` header when present), `colo` when available.
- Startup report logged once per isolate: `{ "event":"dotnet.started", "aot": true|false }` with **no in-Worker clock value** (deployed clocks do not advance during CPU work, S1). Startup time comes from the platform (`startup_time_ms`, DEC-34) and cold CPU/wall from Workers Logs (counts toward Workers Logs; disabled by `CloudflareStartupLog=false`).
- Metrics: optional Analytics Engine package (Could).
- `cf observability tail --worker <name>` and Workers Logs consume the output.

### 11.5 Accessibility (docs; VSIX in 03)

- VS dialog accessibility moved to [03-vs-spec.md](03-vs-spec.md) §4.6.
- Docs: WCAG 2.2 AA for the site (DocFX modern template, checked with axe in CI), alt text on diagrams, code blocks with language labels.

### 11.6 Telemetry

None by default; no phoning home in SDK, generators, templates (the VSIX: US-SEC-03-VS in 03). If added later it MUST be opt-in, documented, and respect `DOTNET_CLI_TELEMETRY_OPTOUT` (US-SEC-03).

---

## 12. Spikes

### 12.0 Rule and overview

**A spike exists only when something must be built and run or measured to answer it.** Questions that documentation, code review, a `--help` lookup or a docs inspection can answer are answered in this spec or become documentation tasks instead (table below). Each spike records its result in **`specs/spike-sX-result.md`** (e.g. `specs/spike-s1-result.md`) and finalises the decisions it names. **Spike code lives in `spikes/SX/` (e.g. `spikes/S1/`) and is kept as part of the codebase, not thrown away**; a shared deploy harness is in `spikes/shared/` (DEC-62). Every spike deploy to the test account also creates a Cloudflare Access application and policy (DEC-63).

**P0 spikes (gating the architecture): S1, S2, S3, S5, S8, S9, S10, S11.** The ID **S4 is reserved for the post-POC Visual Studio spike and now lives in [03-vs-spec.md](03-vs-spec.md) §5** (DEC-54). The IDs **S6 and S7 are reserved and not used**: the two former candidates are now "Deferred investigations (not spikes)" (§12.8) because neither has a concrete need for the POC. Spike dependencies: S1 first; **S2, S3, S5, S8 and S9 start after S1** (they need the S1 host shim and publish output); **S10 follows S5** (it needs S5's finding). **Status: S1, S2, S3, S5, S8, S9, S10 and S11 complete and folded (v0.7 to v0.10); S10's DEC-69 is Settled for Worker `fetch` and DO (round 3).**

| Spike | Topic | Phase | Time-box | Finalises |
| ------- | ------- | ------- | ---------- | ----------- |
| S1 | Loader on workerd | P0 | 2 weeks | DEC-03, 04, 17, 29, 33, 46, 50; budgets §5.2 (size) — **complete (v0.7)** |
| S2 | Startup and cold start (Worker, DO activation, Worker→DO) | P0 | 1.5 weeks (after S1) | DEC-15, 37, 41; §5.2 cold budgets; startup gates — **complete (v0.8)**; DEC-66 |
| S3 | Project shape (SDK layering, test referencing) | P0 | 1 week (after S1) | DEC-14 — **complete (v0.8)** |
| S4 | *Moved to 03-vs-spec.md §5 (post-POC; ID reserved)* | Post-POC | 1.5 weeks | see 03 |
| S5 | `cf` + Wrangler bundling | P0 | 1 week (after S1) | DEC-29, DEC-34, DEC-47, DEC-65 — **complete (v0.8)** |
| S8 | Heap and GC sizing under 128 MB | P0 | 1 week (after S1) | DEC-48; memory budgets; `wasm-tools` prerequisite — **complete (v0.8)**; DEC-67, DEC-68 |
| S9 | JSON memory footprint | P0 | 1 week (after S1) | DEC-11, DEC-13 frame format; STJ ledger entry — **complete (v0.8)** |
| S10 | Concurrent async invocations on one isolate | P0 | 1 week (after S5) | TR-19; DEC-65, DEC-69; WT-ASYNC-PAR — **complete (v0.9; round 3 in v0.10); DEC-69 Settled for `fetch` and DO** |
| S11 | Loader-patch fragility across runtime versions | P0 | local only (no deploy) | DEC-64, TR-1, `CFW2008`/`CFW2011`, DEC-48 note — **complete (v0.10)** |

### 12.0.1 Resolved without a spike

| Question | Answer | Source |
| ---------- | -------- | -------- |
| Which SDK does `dotnet new wasmbrowser` use? Does `blazorwebworker`? | `wasmbrowser` uses `Microsoft.NET.Sdk.WebAssembly`; `blazorwebworker` uses `Microsoft.NET.Sdk.Razor` (not a model for us) | [browser.0.csproj](https://github.com/dotnet/runtime/blob/main/src/mono/wasm/templates/browser/browser.0.csproj) |
| Does the WebAssembly SDK force a RID? | `Sdk.props` sets `RuntimeIdentifier=browser-wasm` when empty (shapes DEC-14/S3) | [Sdk.props](https://github.com/dotnet/sdk/blob/main/src/WasmSdk/Sdk/Sdk.props) |
| Webcil default? | `WasmEnableWebcil` defaults to true; DEC-17 turns it off | Sdk.props, features.md |
| Heap property names and semantics | `EmccInitialHeapSize` multiple of 16384 → `-s INITIAL_MEMORY` and `EmccMaximumHeapSize` (default 2 GB) are both emcc link-time flags; the prebuilt runtime links with `ALLOW_MEMORY_GROWTH=1`, so a cap or an initial heap needs a relink — which the default build does anyway (S1, DEC-48); effect of the values tested in S8 | [browser.proj](https://github.com/dotnet/runtime/blob/main/src/mono/browser/browser.proj), [BrowserWasmApp.targets](https://github.com/dotnet/runtime/blob/main/src/mono/browser/build/BrowserWasmApp.targets), [features.md](https://github.com/dotnet/runtime/blob/main/src/mono/wasm/features.md) |
| Mono GC keys | `MONO_GC_PARAMS` applies on wasm; only `nursery-size` is useful; `mode=`, `minor=split`, `major=marksweep-conc` abort start (S8, DEC-67) | [sgen-gc.c](https://github.com/dotnet/runtime/blob/main/src/mono/mono/sgen/sgen-gc.c), [spike-s8-result.md](spike-s8-result.md) |
| Does the runtime JS use runtime codegen? | **Answered by S1** ([spike-s1-result.md](spike-s1-result.md) §4, §4d): Release `dotnet.native.js` has no `eval`/`new Function`; `dotnet.runtime.js` has one `new Function` (debugger proxy) and three jiterpreter `new WebAssembly.Module` sites (patched dead, P3/P4); no Debug-gated interop `new Function`, no `cspPolicy`; the loader compiles from bytes (patched, P1/P2). | S1 result |
| Workflow time-skipping and DO alarms in tests (OQ-5) | `@cloudflare/vitest-plugin` v1: `introspectWorkflowInstance`/`introspectWorkflow` with `disableSleeps()`, `disableRetryDelays()`, `mockStepResult()`, `mockStepError()`, `forceStepTimeout()`, `mockEvent()`, `forceEventTimeout()`; `runDurableObjectAlarm(stub)`; `createTestHarness`; workflows in `exports` need `miniflare.workflows` (plugin ≥ 1.3.0); `wrangler dev` supports Workflow pause/resume/restart/terminate | [test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/), [harness](https://developers.cloudflare.com/workers/testing/test-harness/interact-with-workers/), [changelog](https://developers.cloudflare.com/changelog/post/2026-03-23-local-dev-instance-methods/) |
| `--secrets-file` format; D1 create/list; Worker delete | JSON or `.env`; `cf d1 create --name`, `cf d1 list`; `cf workers delete --force` | [migrate](https://developers.cloudflare.com/cf/wrangler/migrate/), [agents](https://developers.cloudflare.com/cf/agents/) |
| DO lifecycle and Workflow/Queue config shapes | `exports.durableObject({ storage, state?, renamedTo? })`; `exports.workflow({ name, limits, concurrency, schedules, defaultRetention, jurisdiction })`; `bindings.workflow({ name, worker, exportName })`; `triggers.queue({...})` | [cloudflare-config](https://developers.cloudflare.com/cf/projects/cloudflare-config/) |
| Exact `cf workers secrets update` flags | **Documentation task** (not a spike): read `cf workers secrets update --help` against the GA CLI and fill the secrets docs; owner phase **P2** (secrets/bindings docs; re-check at P8) | `cf` CLI help |
| Build Output emission feasibility (DEC-06, US-SDK-10) | **Documentation task** (not a spike): inspect the `cf` Build Output docs at `cf` 1.0 GA; owner phase **P8** (post-POC GA re-verification) | cf docs at GA |
| Module rules in the `cf` builder API | Not exposed, and **not needed**: `cf` emits Build Output v1 (no `wrangler.config.ts`); CompiledWasm/Data defaults apply to 7–407 modules and the nested layout (S5, DEC-29). A user `wrangler.config.ts` is honoured | [cf wrangler](https://developers.cloudflare.com/cf/wrangler/), [spike-s5-result.md](spike-s5-result.md) |
| `FinalizationRegistry`, `request.signal`, `import.meta.url` (OQ-7) | `FinalizationRegistry`/`WeakRef` on via `enable_weak_ref` (default since 2025-05-05); `request.signal` fires on disconnect for compat dates ≥ 2026-11-17; new module registry default 2026-11-17 provides `import.meta.url` | [compat flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/) |
| `process.versions.node` under `nodejs_compat` | Compat dates ≥ 2026-08-04 enable `nodejs_compat`/`_v2` by default (Node 24 from 2026-11-24); decision DEC-46; the loader behaviour under the chosen flags is proven in S1 | compat flags |
| Queues defaults and limits (OQ-11) | See §7.2 | [limits](https://developers.cloudflare.com/queues/platform/limits/), [configure](https://developers.cloudflare.com/queues/configuration/configure-queues/) |
| Isolate sharing between DO instances (OQ-4) | Measured: S2 saw 2 of 90 .NET DO activations share an isolate, S8 saw 12 of 12 separate; rate not established; per-instance state must not live in statics (DEC-41) | [how Workers works](https://developers.cloudflare.com/workers/reference/how-workers-works/), S2, S8 |
| VS 2026 extensibility facts | *Moved to [03-vs-spec.md](03-vs-spec.md) §5.7 (post-POC).* | — |

### 12.1 S1 — Loader on workerd

**What the spike will build** (`spikes/S1/`): a hello-world .NET 11 `browser-wasm` app (jiterpreter off, Release runtime flavour and a Debug flavour); a hand-written `host.mjs` (§6.1) importing `dotnet.native.wasm` as `WebAssembly.Module` and handing it to the patched stock loader; two assembly layouts (`.bin` Data imports and Webcil `.wasm` CompiledWasm imports); the `cfw-scan` tool; a Node-compat harness (template config with `no_nodejs_compat`/`no_nodejs_compat_v2` vs Node compat on vs host masking `process`); an init-instrumentation shim that spies on `crypto.getRandomValues`, `setTimeout`/`setInterval`, `fetch`, `Date.now`, `performance.now`; a handle-release test using `FinalizationRegistry`; run under `cf dev` and deployed to a test account.

**What the spike will show us:** (1) whether the stock loader can be driven without compile-from-bytes; (2) the `cfw-scan` result on the *real* `dotnet.native.js` (any `eval`/`new Function` call sites — decides patch vs relink, DEC-50); (3) loader behaviour with the chosen compat flags versus masked `process` (DEC-46); (4) Release vs Debug flavour; (5) the global-scope audit: which forbidden APIs init touches, whether the clock is valid, and whether Eager or partial-eager is possible (feeds DEC-15); (6) Webcil vs `.bin` startup and deploy-validation cost (DEC-17, DEC-29); (7) per-component size (finalises §5.2 sizes, `System.Net.Primitives` re-decision DEC-33 and the BCL allow-list closure); (8) handle release via `FinalizationRegistry` works in workerd (TR-2).

**Why we need this spike:** the stock loader and Emscripten glue are only inspectable statically; whether workerd accepts the resulting module and which APIs init actually calls can only be observed by running it (TR-1, TR-10, TR-13). Unblocks US-RT-01, US-RT-02, US-RT-03, US-RT-09 and every handler story.

**Exit criteria:** (1) `GET /` returns a string computed in C#. (2) `cfw-scan` finds no forbidden constructs in the built output (or a documented patch/relink removes them). (3) Deploy accepted with no codegen error and no 10021. (4) JSExport async and JSImport sync/async round trips work. (5) Node compat off works (flags) or masking works (fallback), with the loader on the shell path. (6) Global-scope audit report written; Lazy proven to deploy. (7) Sizes recorded per component; Webcil vs `.bin` decision applied. (8) Handle-release leak test passes (100 k requests).

**Fallback:** patch `dotnet.runtime.mjs`/`dotnet.native.mjs` at publish time; if impossible, relink with `-sDYNAMIC_EXECUTION=0` (needs `wasm-tools`); if still blocked, escalate to Cloudflare/Microsoft with a minimal repro and pause the project.

**Time-box / phase:** 2 weeks, P0.

**Result (S1 complete, commit `d3c6c20`; full evidence in [spike-s1-result.md](spike-s1-result.md)):** all eight exit criteria met. The loader needs the patch set P1–P6 + B1 (DEC-64); async interop needs the timer pump (DEC-65); Lazy is the only startup mode and Eager is impossible with the stock loader (DEC-15); Webcil gives no gain (DEC-17); `InvariantGlobalization=true` forces a relink so `wasm-tools` is a prerequisite (DEC-48); `HttpStatusCode` costs 8.3 KiB (DEC-33); Node-compat flags and `process` masking both work (DEC-46); handle release works (TR-2 retired). Hello is 3.17 MB raw / 1.14 MB gzip (§5.2). Caveats: single-sample timings, 4 assemblies, one laptop, deployed leak run at low per-isolate volume.

### 12.2 S2 — Startup and cold start

**What the spike will build** (`spikes/S2/`): the S1 Worker plus the Orders sample skeleton (HTTP + D1 + Counter DO + OrderWorkflow stub); a deploy-and-measure harness that uploads a fresh version, sends the first request, and extracts CPU and wall time from the Workers Logs invocation log; scenarios: (a) stateless Worker first request, (b) first RPC to a never-used DO name (DO activation), (c) Worker → DO chain with both cold; Lazy only (Eager is removed, DEC-15), plus the **partial-eager item** (needs a loader patch that drives `create()` synchronously up to its first timer; worth it only if `WebAssembly.instantiate(module, imports)` dominates first-request cost), ICU vs invariant startup, and JIT vs AOT variants; measurement uses platform-reported CPU/wall, deploy-reported Startup Time and external wall time, never in-Worker clocks.

**What the spike will show us:** deploy/upload-reported `startup_time_ms` (module parse + global scope under Lazy); cold first-request CPU/wall (DEC-37); **per-DO-activation cold start** and the Worker → DO chain (DEC-41); memory high-water per scenario; whether warm requests meet the warm budgets; whether tightening the startup gates to measured p95 × 1.5 is justified. Feeds DEC-15, DEC-37, DEC-41, §5.2 and PT-START/PT-COLD/PT-COLD-DO/PT-COLD-CHAIN thresholds.

**Why we need this spike:** cold-start cost is a first-order concern even for stateless Workers because isolates are not long-lived and routing is not sticky; no documentation gives numbers for a .NET runtime. The costs exist only in a deployed, fresh isolate (TR-11, TR-14, R3, R12).

**Exit criteria:** p95 over ≥ 10 runs in ≥ 2 regions documented for all three scenarios; Lazy within the DEC-37/DEC-41 budgets or the budgets recalibrated with justification; partial-eager decision (pursue / drop) recorded; the timer pump (DEC-65) verified for `alarm`/`queue`/`scheduled`/DO entry points (WT-ASYNC-SEQ); startup gates tightened per measurement; plan implication (Free/Paid) restated with data.

**Fallback:** Lazy stays default; trim further; reduce heap; if cold start is unacceptable even for stateless Workers, publish the plan implication and the measured numbers and treat startup as the headline limitation of the POC (no snapshot mitigation, DEC-43).

**Time-box / phase:** 1.5 weeks, P0 (after S1).

**Result (S2 complete; [spike-s2-result.md](spike-s2-result.md), `spikes/S2/`):** all exit criteria met, with caveats. The S2-derived cold figures (slowest-region p95 × 1.5: hello 520 / 600, Orders JIT 735 / 915, Orders AOT 665 / 835, DO activation 310 / 760, chain 510 / 960; startup 60 / 120, AOT 110 / 200) are **S2 reference data, not gates**; the budgets are 50 % of the documented limits (§5.2, DEC-37: 500 ms startup, 15 s CPU). Partial-eager is closed (instantiate is < 2 % of init) and Eager rejected (DEC-15). AOT is an opt-in (DEC-66). **The Free plan is not viable** (every cold request exceeds 10 ms, by 3.4× to ≈ 59×); **Paid is the baseline** (DEC-16). DO activation carries ≈ 240 ms of .NET-independent overhead and 2 of 90 activations shared an isolate (DEC-41). Pump per entry kind (DEC-65). Caveats: IAD hello is one batch of 10; the Free-plan 1102 is inferred, not tested; DO AOT/ICU not measured.

### 12.3 S3 — Project shape

**What the spike will build** (`spikes/S3/`): a wrapper SDK `Cloudflare.Workers.Sdk` prototype that imports `Microsoft.NET.Sdk.WebAssembly` props/targets (inference to prove); Candidate A (single project, RID pre-set to host for build, SDK sets `browser-wasm` itself when `_IsPublishing=true`; fallback A′ with `-p:CloudflarePublish=true`); Candidate B (`Orders.Core` library + thin `Orders.Worker`); an xUnit v3 test project referencing each; run with `dotnet test` and VS Code unit-test attach debugging (C# extension), and Rider (Could).

**What the spike will show us:** whether a wrapper SDK can import the WebAssembly SDK cleanly; whether pre-setting `RuntimeIdentifier` (given `Sdk.props` forces `browser-wasm` when empty) restores and builds on the host and still publishes for `browser-wasm`; whether `PublishRuntimeIdentifier` is really ignored when `RuntimeIdentifier` is set (recalled; **S3: ignored only when the RID is a global property**); whether `_IsPublishing=true` is set on each POC publish path — `dotnet publish` and `dotnet msbuild -t:Publish` (macOS has no standalone `msbuild`) — and whether fallback A′ is needed (the VS Publish profile path is in 03, FC-1); whether a test project can reference an Exe that will later publish for WASM; what the user sees in VS Code. Finalises DEC-14 and the template shape. (VS Publish profile and VS Test Explorer checks moved to 03 §5.8, FC-1.)

**Why we need this spike:** MSBuild/SDK interplay and RID/restore behaviour cannot be judged from reading props files (R6). Unblocks US-SDK-01, US-SDK-07, US-DX-01/02.

**Exit criteria:** `dotnet test` works with no extra user steps on macOS (and Linux where cheap; Windows post-POC); unit-test debugging works in VS Code (attach via `launch.json`); both publish paths produce the S1-compatible output (or A′ is adopted for the ones that do not); a chosen candidate is documented.

**Fallback:** Candidate B becomes the template shape.

**Time-box / phase:** 1 week, P0 (after S1: needs the S1 host shim and publish output).

**Result (S3 complete; [spike-s3-result.md](spike-s3-result.md), `spikes/S3/`):** Candidate A is **Settled** and B the documented fallback (DEC-14). `dotnet test` passes on macOS (A 5/5, B 3/3) and Linux (A 5/5); both publish paths give the S1-compatible output once A′ and the CFW3001–CFW3003 guards are in place; the VS Code debug recipe is a background `-waitForDebugger` task. Caveats: the Linux publish was not run (TLS-intercepting proxy); the VS Code debug flow was **observed by the user on 2026-11-26** (macOS, candidate A; attach by `processName`, breakpoint hit, 5/5 pass), so only the Linux publish remains unrun; the wrapper SDK pack is POC-only and couples to SDK internals (canary `run-all.mjs`).

### 12.4 S4 — Moved to 03-vs-spec.md

The Visual Studio 2026 extension spike (all five headings, OQ-17 and the recorded research facts) is in [03-vs-spec.md](03-vs-spec.md) §5. **The ID S4 stays reserved there;** it is not part of P0 (DEC-54).

### 12.5 S5 — `cf` + Wrangler bundling

**What the spike will build** (`spikes/S5/`): a `cloudflare.config.ts` + `cloudflare.dotnet.ts` project over the S1 output with Wrangler in `package.json`; deploys to a test account of: the Worker folder, a DO class lifecycle sequence (created → renamed → deleted), a Workflow export and a queue consumer; capture of what `cf` hands to the bundler (Build Output v1).

**What the spike will show us:** whether CompiledWasm/Data default rules apply to what `cf` hands to Wrangler (module rules are not exposed by the `cf` builder API) so `.bin` → Data and `.wasm` → CompiledWasm work unmodified (DEC-29); whether cf's config loader resolves `import … from "./cloudflare.dotnet.ts"`; whether `cf deploy` / `cf workers versions create` print `startup_time_ms` (DEC-34); whether a real deploy applies DO `state` transitions as documented (DEC-47); validation time for many modules. (The `cf workers secrets update` flags and Build Output emission feasibility are documentation tasks, §12.0.1.)

**Why we need this spike:** these require a real `cf` and a real account; docs describe the config shape but not the generated Wrangler build settings or output text (TR-3, TR-4). Unblocks US-DEP-01…04, US-ENV-03/04, US-DO-13.

**Exit criteria:** `cf deploy` succeeds unmodified with no custom rules, or the needed settings are documented and generated by the SDK; fragment import resolved; DO state transitions accepted; `startup_time_ms` source identified.

**Fallback:** `wrangler.jsonc` generation with explicit rules (`CloudflareGenerateWranglerJsonc`), or a custom bundling step.

**Time-box / phase:** 1 week, P0 (after S1).

**Result (S5 complete; [spike-s5-result.md](spike-s5-result.md), `spikes/S5/`):** the fragment import resolves; `cf` emits Build Output v1 and **no `wrangler.config.ts`**; the module defaults apply unchanged to 7–407 modules and the nested layout (DEC-29); the DO lifecycle created → renamed → deleted is applied as documented (DEC-47); the `startup_time_ms` source is `cf workers versions get` or the `Worker Startup Time` line (DEC-34); the pump is required for `fetch`, `queue`, `scheduled` and not for DOs (DEC-65). **New finding: K concurrent async C# calls on one isolate give 1 success and K−1 hangs** (local; TR-19, S10). Teardown must handle queue consumers, Queues and Workflows (§14.9).

### 12.6 S8 — Heap and GC sizing under 128 MB (new)

**What the spike will build** (`spikes/S8/`): a stress Worker and a DO with configurable `MONO_GC_PARAMS` (`soft-heap-limit`, `max-heap-size`, `nursery-size`), and a matrix of the initial heap (`EmccInitialHeapSize`) and `EmccMaximumHeapSize` on the relinked default build; allocation scenarios (many small, a few large, retained and transient, 1 MiB step outputs, 100-row D1 results).

**What the spike will show us:** high-water memory per scenario; whether GC limits alone keep the isolate under 128 MB (linear memory is included and never shrinks); whether `MONO_GC_PARAMS` set through `environmentVariables` actually applies on wasm (an inference); whether the initial heap has any effect without a relink, and whether a relink (and so the `wasm-tools` workload) is required by default; what happens at the limit (isolate replacement, error 1102); per-DO-activation behaviour.

**Why we need this spike:** 128 MB includes wasm linear memory, the prebuilt runtime grows memory freely up to 2 GB, wasm memory cannot shrink, and no documentation states safe values (TR-12). Finalises SDK heap defaults (GC properties first; `CloudflareHeapInitialMB` only if effective), the memory budgets in §5.2, (the `wasm-tools` prerequisite is settled by S1, DEC-48; US-RT-06).

**Exit criteria:** recommended defaults documented and verified under load; behaviour at the limit documented; relink decision recorded.

**Fallback:** if GC limits do not apply, rely on the link flags (the default build already relinks); if still unsafe, lower payload caps (`CloudflareMaxBodyBytes`) and document the ceiling.

**Time-box / phase:** 1 week, P0 (after S1).

**Result (S8 complete; [spike-s8-result.md](spike-s8-result.md), `spikes/S8/`):** `MONO_GC_PARAMS` applies on wasm; `nursery-size=2m` is the only effective default; linear memory is 1.4–3.3× the live heap in 20 % steps (DEC-67, §5.2, §6.8). The platform did not enforce 128 MiB on the test account (observation only). **A dead .NET runtime stays dead for its isolate; the host must detect it and force a recycle; `ctx.abort()` does not recover a DO (DEC-68, TR-20).** Caveats: one account, one colo; the Workflow entry and DO storage interplay are untested.

### 12.7 S9 — JSON memory footprint (new)

**What the spike will build** (`spikes/S9/`): benchmark Workers comparing, for internal frames and typical payloads (small request JSON, 100-row D1 result, 1 MiB Workflow step output): (a) STJ source-gen serializer; (b) `Utf8JsonReader/Writer` directly with no serializer; (c) parsing in JS (`JSON.parse`) and handing typed fields or bytes across the boundary; (d) a minimal custom reader/writer for internal frames only.

**What the spike will show us:** peak and steady managed heap, linear-memory high-water, allocations per operation, CPU, and trimmed size delta for each option. Finalises DEC-11/DEC-13 (interop frame format), the STJ ledger entry (Accept remains provisional until S9) and any custom-writer decision.

**Why we need this spike:** STJ is CPU-efficient but its memory footprint is the concern inside a 128 MB isolate; only measurement on the Mono wasm runtime can answer (TR-15).

**Exit criteria:** a table of measurements per option and payload; a recommendation per path (internal frames, user payloads, large step outputs); the ledger entry updated.

**Fallback:** keep STJ source-gen for user types and use `Utf8JsonReader/Writer` for all internal frames; JS-side parsing for large D1 results if (c) wins.

**Time-box / phase:** 1 week, P0 (after S1: needs the S1 Worker harness).

**Result (S9 complete; [spike-s9-result.md](spike-s9-result.md), `spikes/S9/`):** CPU, not memory, is the constraint. Internal frames use `Utf8JsonReader/Writer`, user payloads STJ source-gen, large results are parsed in JS and cross as typed columns (DEC-11, DEC-13, §6.3, §6.10); the custom reader/writer is post-POC; the STJ ledger entry and TR-15 are updated; TR-21 records the JSON CPU risk.

### 12.8 Deferred investigations (not spikes)

The IDs **S6 and S7 are reserved and must not be reused.** These are *not* spikes: neither has a concrete need for the POC. Each has a trigger that would promote it to a spike.

| Investigation (reserved ID) | What it would be | Why it is not a spike now | Promoted to a spike when |
| ----------------------------- | ------------------ | ---------------------------- | -------------------------- |
| CoreCLR-WASM (S6) | Build hello with `UseMonoRuntime=false` on .NET 11 and compare size and startup (tracked at [dotnet/runtime#121511](https://github.com/dotnet/runtime/issues/121511)) | The POC targets Mono (DEC-01); CoreCLR-WASM is not needed | CoreCLR-WASM becomes the default runtime for browser-wasm, or .NET 12 previews ship with it supported |
| Visual Studio 2026 extension (S4) | Spike with its five headings | *Moved to [03-vs-spec.md](03-vs-spec.md) §5*: no VS 2026 / Windows agentic environment for the POC | The post-POC follow-up starts (03 §2 prerequisites met) |
| Debugging in workerd (S7) | Attach a .NET debugger via workerd's DevTools inspector and the Mono debugger proxy (CDP) | Supports only US-DX-12 (Could); log-based debugging suffices for the POC | US-DX-12 is promoted to Should or Must |

### 12.9 S10 — Concurrent async invocations on one isolate (new)

**What the spike built** (`spikes/S10/`): host-shim variants (`host.mjs` with selectable modes: the S1/S5 baseline plus candidate host-level fixes), a Worker `fetch` entry and a Durable Object (RPC and `fetch`) that call the same S1 C# (`Task.Delay` plus a JS promise, and a synchronous call), and a concurrency harness (burst matrix, deliberate overlap, local under `cf dev` and deployed, Worker and DO).

**What the spike will show us:** the root cause of the failure (S5: K concurrent async C# requests on one isolate give 1 success and K−1 hangs); a correct host-level fix and what it costs (latency, throughput, size); whether Workers and Durable Objects behave the same; and what the "permanent wedge" seen in early S5 runs was.

**Why we need this spike:** Workers send concurrent requests to one isolate and DOs interleave requests at awaits, so the runtime is incorrect under ordinary load until this is understood. It is architecture-level and could only be settled by reproducing and measuring it (TR-19; follows S5 §6 and S1 §4a, DEC-65).

**Result (S10 complete; [spike-s10-result.md](spike-s10-result.md), `spikes/S10/`):** root cause described empirically (one native Mono timer armed by the first overlapping request; a request awaiting its own-context promise with no Mono timers of its own is cancelled as hung; a foreign promise is safe; why is unknown); the per-isolate FIFO lock `mutexfifo` fixes it in Workers and DOs locally (7,500 requests, 0 failures) and deployed (580 overlap groups, 2,725 requests proven on one isolate; 400 DO bursts; 0 failures) at a throughput cost (DEC-70). The permanent wedge is the overlap failure itself, not a client abort. **Round 3 (2026-11-26):** the scheduler fallback fixes the `1101` hangs (5 of 30 attempts failing before, 0 of 90 after); C1 and C2 closed on the final build (§15; DEC-69). **Status: complete; DEC-69 Settled for Worker `fetch` and Durable Objects; other entry kinds per OQ-31** ([spike-s10-result.md](spike-s10-result.md); DEC-69, DEC-70, TR-19). Upstream: drafts [S10-workerd-bug.md](S10-workerd-bug.md) and [S10-dotnet-runtime-bug.md](S10-dotnet-runtime-bug.md) (the user files them).

### 12.10 S11 — Loader-patch fragility across runtime versions (new)

**What the spike built** (`spikes/S11/`): a dry-run harness that applies the DEC-64 loader patch set (S1's P1–P6 and B1, as implemented in `spikes/S1/scripts/stage.mjs`), S10's scheduler-hook layout assertions A1–A9 and the `cfw-scan` allow-list counts to the browser-wasm runtime-pack JS files of every .NET version available locally (10.0.9, 10.0.14, 11.0.0, prebuilt and relinked glue), and records the expected and actual match count per patch, per file and per version; plus adapted patterns, a capture lint, a tested-version policy and a `cf dev` functional smoke test. Local only: no deploys, no cloud commands.

**What the spike showed us:** how many patches and assertions survive a runtime version change, what kind of change breaks them (minifier renames, reordered code, logic changes), and how hard each break is to adapt. A major version (10 → 11) broke 5 of 6 required patches, one of them silently (P2: the count passed, the first request returned 500), and added a Node `import()` site that no count covered; the one servicing pair (10.0.9, 10.0.14) was patch-neutral (n = 1). The adapted set (captured identifiers, exact counts per tested version, post-conditions, one new patch) passed on all three versions and in `cf dev`. S10's A5/A6 failed on prebuilt glue; shape-tolerant versions pass on all four single-thread targets, and A7–A9 pass without adaptation.

**Why we needed it:** DEC-64 makes the patch step mandatory and had only been tested against 11.0.0. If patches broke on every servicing release, users could not publish until we shipped an SDK update, and the distribution model had to be chosen before implementation.

**Exit criteria (met):** patch, assertion and scan results per local runtime pack documented; failures classified; an adapted set proven on every local Mono pack including a functional check; an untested-version policy and a distribution model chosen (**patch in place at build time + tested-version list + CI canary**; pre-patched files only as a fallback). **Result ([spike-s11-result.md](spike-s11-result.md), `spikes/S11/`):** DEC-64 amended; `CFW2008` extended and `CloudflareAllowUntestedRuntime` added; `node-builtin-import` scan rule (`CFW2004`); TR-1 and MT-LOADER-PATCH extended. **Not tested:** a relinked .NET 10 glue, a real SDK 10, deployment of the 10.x workers, and the DEC-69 host on prebuilt glue or .NET 10. **Status: complete.**

## 12A. Technical risk register

IDs are stable. "Spike" names the spike that retires or measures the risk.

| ID | Risk | Mitigation | Spike |
| ---- | ------ | ------------ | ------- |
| TR-1 | Runtime pack update breaks the loader patch set | **Mitigated (S1), measured (S11):** a major version broke 5 of 6 required patches (P2 silently, count passed) and added an uncovered site; the one tested servicing pair was patch-neutral (n = 1). Mitigations: exact counts per tested version, post-conditions, capture lint, tested-version list and `CloudflareAllowUntestedRuntime` (`CFW2008`), `node-builtin-import` scan rule (`CFW2004`), and a **CI canary that runs the patch harness plus the functional smoke test on every servicing release or preview as it appears** (the existing monthly servicing check and next-preview matrix row; no new test ID); MT-LOADER-PATCH. Pre-patched files are the fallback (judgement-call trigger: two servicing breaks in one release cycle). Residual: a release that keeps counts and shapes but changes behaviour | S1, S11 |
| TR-2 | `FinalizationRegistry`/handle release unreliable in workerd | **Retired (S1):** callbacks fire (99.3–99.6 % finalised after 100 k requests), memory plateaus, explicit `Dispose()` recommended. Residual: the deployed run had low per-isolate volume and one run per arm locally (S8 re-measures per isolate) | S1 |
| TR-3 | Wrangler module-rule defaults differ for the Worker bundle (no generated `wrangler.config.ts` exists; Build Output v1) | **Retired (S5):** defaults applied unchanged to 7–407 modules; `.bin` Data convention | S5 (done) |
| TR-4 | `cf` command syntax changes at GA | `cf` usage centralised in docs snippets and CI scripts; re-verify checklist at GA | S5 |
| TR-5 | D1 numbers lose precision | DEC-27 | — |
| TR-6 | Workflow replay re-executes code outside steps | Analyzers + test runner (non-determinism detection) | — |
| TR-7 | Binary size growth through BCL features pulled by user code | Size report, ledger, per-assembly caps | S1 |
| TR-8 | *Moved to [03-vs-spec.md](03-vs-spec.md) §8 (ID kept).* | — | S4 (03) |
| TR-9 | Free plan expectations | Docs, template README; Paid is the supported baseline (DEC-16) | S2 |
| TR-10 | Mono/Emscripten init uses APIs disallowed in global scope or a clock that returns the epoch; error 10021 at deploy | **Retired for Lazy (S1):** init needs `setTimeout(0)`, `Date.now`, `performance.now` and nothing else; Eager is impossible with the stock loader and removed (DEC-15); Lazy deploys with no 10021; the clock reads 0 at module scope and does not advance during CPU work (DEC-34). Open: partial-eager (S2) | S1 |
| TR-11 | DO/hibernated WebSocket wakes in a fresh isolate and pays a cold .NET start (**raised: first-order**) | Lean DO classes and `OnInitAsync`; per-activation budgets (DEC-41, §5.2: CPU p95 201 ms, wall 506 ms incl. ≈ 240 ms platform overhead); no snapshot mitigation (DEC-43) | S2 (measured) |
| TR-12 | Wasm linear memory grows without shrinking; the runtime allows growth up to 2 GB unless capped; isolate exceeds 128 MB (error 1102) | GC limits + link flags (the default build relinks); payload caps; S1 saw 80–96 MB linear memory under churn | S8 (measured: `nursery-size=2m`, 20 MB live budget, 128 MiB stays the budget; DEC-67) |
| TR-13 | Node-compat misdetection: compat dates ≥ 2026-08-04 define `process.versions.node` and the loader takes Node paths | **Mitigated (S1):** flags `no_nodejs_compat`/`no_nodejs_compat_v2` put the loader on the shell path; masking `process` is a proven fallback; with Node compat on the loader still initialises but P5/P6 must not be combined with it; `CFW2010` warns, and the authoritative check reads `.cloudflare/output/v1/config.json` (DEC-46) | S1 |
| TR-14 | Cold start is first-order for **stateless** Workers too (isolates short-lived, routing not sticky) and a Worker → DO chain can pay two cold starts (**priority raised**) | DEC-37/DEC-41 budgets (§5.2); PT-COLD, PT-COLD-DO, PT-COLD-CHAIN; Paid baseline (DEC-16); AOT opt-in (DEC-66); documented as the headline limitation | S2 (measured) |
| TR-15 | System.Text.Json memory footprint (allocations, linear-memory growth) is too high for 128 MB | **Mitigated; not realised at single-operation level (S9):** 1 MiB operation peaks at 14–20 MB managed; `Utf8JsonReader/Writer` for internal frames; JS-side parsing for large payloads (DEC-11). The measured risk is CPU: TR-21 | S9 (done) |
| TR-18 | The request-context linger (timer pump, DEC-65) is required for async continuations | **Verified per entry kind (S1, S2, S5):** required for `fetch`, `queue`, `scheduled` (local only); not for DO RPC/`fetch`/`alarm()`; Workflow only under `cf dev`; WT-ASYNC-SEQ (no awaited I/O after the managed call returns) | S1, S2, S5 (done) |
| TR-19 | **Overlapping async managed calls on one isolate fail** (K−1 of K "hung"; poisoned isolate ≥ 29 min; stateless Workers; DOs did not fail in S10) | **Mitigated (S10 round 3): per-isolate FIFO call lock with scheduler fallback (DEC-69), Settled for Worker `fetch` and DO**; cost DEC-70; WT-ASYNC-PAR. Limits: other entry kinds (OQ-31), two unexplained earlier-build events, untested 60 s hold default, init-abort coldness | S5 found; S10 (complete) |
| TR-20 | **A dead .NET runtime stays dead for its isolate** (fatal GC abort, failed instantiate; 76 of 76 probes over 318 s) and the platform does not recycle it | DEC-68: detect, fail fast, force a recycle (JS-memory allocation after the response); `ctx.abort()` does not help a DO; WT-DEAD-RUNTIME; Workflow case untested | S8 |
| TR-21 | **JSON CPU on the Mono interpreter** (≈ 2.6 MB/s STJ, 3.3 `Utf8JsonReader`, 4.8 custom for 1 MiB deserialise) against the plan CPU limit | JS-side parsing with typed handoff for large payloads (DEC-11, DEC-13); AOT opt-in (DEC-66: 6–19× faster); Paid baseline; docs warning for large `Json<T>()` | S9 |
| TR-22 | **Serialisation cost of the lock:** one async managed call in flight per isolate; latency ≈ K × call time; DO async throughput ≈ 13× lower | DEC-70: documented limitation; short async calls, batched I/O, scale by isolates; sync bypass; **no per-DO-class opt-out** (DEC-69) | S10 |
| TR-23 | **Recycle bystander effect:** in-flight requests on a suspect or dead isolate fail (1102 / `exceededMemory`; DO: "isolate exceeded its memory limit and was reset") when the host recycles it | DEC-68/DEC-69: recycle only after a fail-fast decision; the next request is on a fresh isolate. **Evidence (S10 round 3):** 42 failures on the final build, all `1102`; 36 attributed, **0 of those on an isolate that had never carried a stuck call or recycle**, 6 unattributed; 0 harmed neighbour probes in 2,950 (controls (a)–(c) on the earlier `cfnet-s10-c2fix` build, S10 §15.3, not the final build; the final-build controls (b) and (c), 984 probes each, §15.7, had 1 failure each, one on the hit isolate and one unattributed); without the recycle a suspect isolate fails up to 25 % of probes, so the recycle stays | S8, S10 |
| TR-24 | **Reliance on unexplained platform behaviour:** why workerd cancels a request awaiting its own-context promise but not a foreign one, and why DOs are not affected, are unknown and could change | WT-ASYNC-PAR in CI (Worker and DO, local and deployed); the lock does not depend on the DO exemption. **Upstream (researcher-sourced, not verified by S10):** [workerd #8674](https://github.com/cloudflare/workerd/issues/8674) (an `IoContext` with no pending event triggers `abortFromHang()`; the likely hang mechanism); [workerd #7517](https://github.com/cloudflare/workerd/issues/7517) (a DO counterexample: an idle DO's promise settled during another request aborts the DO; supports locking DOs); [workerd #8228](https://github.com/cloudflare/workerd/issues/8228) (promises from optimised code lack a context tag; a hot-loop check did not change S10's rule). Draft reports: `S10-workerd-bug.md`, `S10-dotnet-runtime-bug.md` (the user files them) | S10 |
| TR-25 | **Lock re-entry deadlock:** the DEC-69 lock is held until the managed Task completes, so Workflow step callbacks, `Task.WhenAll` of steps, and a Worker → DO call in the same isolate (always under `cf dev`; S2: 2 of 90 deployed) could deadlock | DEC-73: logical-call token (same-invocation re-entry) and lock lending scoped to the outbound call; fallback: dev-only same-isolate path and 503 `lock-reentry`; **WT-ASYNC-NEST gates P3/P4** | WT-ASYNC-NEST (P3) |
| TR-26 | **Latency note (downgraded from a budget deviation by the 50 % budget rule, DEC-37):** a cold SQL-backed DO costs more than the S2 reference: **first use of storage costs about 120 ms CPU at p95** (managed SQL/KV first call; System.Text.Json +12–20 ms), so the Counter's DO CPU is p95 392.5 / max 497 ms and the chain 550.5 / max 636 ms (n ≥ 30, AMS) against the S2 reference of 310 and 510 ms, **and against the 15 s CPU budget it is met by a factor of ≥ 23**; DO wall p95 832 ms (not gated). **IAD (2–5× AMS CPU) is unmeasured** (even 5× is about 3.2 s, far inside 15 s) | Optional, post-POC: trim the managed SQL first-use path; AOT opt-in for DO-heavy Workers (DEC-66; AOT brings the Counter DO CPU to 297.8 but not the DO wall, IMP-76); the ≥ 2-region PT-COLD-DO run; the data is in §5.2 | P3 (IMP-58, IMP-59, IMP-76); §20.4 |

## 13. Documentation plan

Requirements: US-DOC-01…08 and all stories' "docs" criteria. Goal: documentation that follows regular .NET expectations — **Quick start, Beginner, Intermediate, Advanced (API reference)** — in the learn.microsoft.com style, fully compiled and tested.

### 13.1 Toolchain and principles (DEC-20)

- **DocFX** (current .NET docs-as-code tool): Markdown content + `xref` links + API reference generated from XML doc comments (`CS1591` as an error in shipped packages, so reference coverage is 100 % by construction). Output is a static site (deployed to Cloudflare Workers Static Assets/Pages; PR previews via `cf previews deploy`/preview deployments).
- Source in `docs/`, versioned with the code; every PR that changes public API or behaviour changes docs (PR template checkbox, enforced by a CI check on `PublicAPI.Unshipped.txt` changes requiring `docs/` or `api` doc changes).
- **Snippets are code, not text** (DEC): all code samples live in `samples/**` as compiled projects with region markers (`// <snippet_name>`), included via DocFX `[!code-csharp[](…?name=snippet_name)]`. Snippet projects are built in CI on every PR; a broken or missing snippet fails the build (US-DOC-06).
- Command-line examples are in `docs/**/commands/*.sh` and `*.ps1` executed in CI against fixtures where possible (quick start is executed end to end, §14.9).
- Style: second person, present tense, active voice; Microsoft Writing Style Guide; one H1 per page; every page has a **front-matter**: title, description, author/owner, `ms.date`-equivalent last-reviewed date, applies-to (package versions, `cf` version).
- Every unverified external fact is marked with a "Verify" admonition until confirmed (e.g. `cf` syntax before 1.0 GA).
- Content templates in `docs/_templates/` for: Quickstart, Tutorial, How-to, Concept, Reference, Troubleshooting, Diagnostic page.

### 13.2 Tier 1 — Quick start (US-DOC-01)

One page, ≤ 10 minutes, tabs for **CLI** and **VS Code** (macOS first; Windows/Linux where cheap). Visual Studio tab and screenshots are post-POC (US-DOC-01-VS, 03 §7). Steps:

1. **Prerequisites** (table): .NET 11 SDK, **the `wasm-tools` workload (`dotnet workload install wasm-tools`; the default build relinks the native runtime because invariant globalization is on, DEC-48)**, Node.js LTS, `npm i -g cf`, `cf auth login`, Workers Paid account (callout explaining why).
2. **Install templates**: `dotnet new install Cloudflare.Workers.Templates` (POC: from the local feed folder).
3. **Create**: `dotnet new cfworker -n Hello`, then `code Hello` (VS Code recommends the C# extension from `.vscode/extensions.json`). Try an item template: `dotnet new cfworker-handler -n Greet --trigger http --route "greet/{name}" -o Handlers --namespace Hello.Worker.Handlers`.
4. **Run locally**: in VS Code run the task **cf: dev** (it depends on `publish`), or `cd src/Hello.Worker && npm install && dotnet publish -c Release && cf dev`; curl/browse `http://localhost:8787/hello/Ada` (no route prefix; matches `[HttpRoute("GET", "hello/{name}")]`).
5. **Inspect size**: view the publish size report (explains budget).
6. **Deploy**: `cf deploy`; copy the URL.
7. **Logs and clean up**: `cf observability tail --worker hello`; how to delete the Worker (`cf workers delete`; `--force` when non-interactive).
8. **Next steps** links to Beginner tutorials.

Acceptance: ET-QUICKSTART has two legs (DEC-39): **WT-QUICKSTART** runs the Quick start locally in workerd (template → publish → `cf dev` → curl, no deploy) on **macOS (the POC machine) for every PR, and on Linux where cheap**; **ET-QUICKSTART** adds the deploy to a test account (auto-teardown by derived name) on **label, nightly and at release** (macOS; Linux where cheap); **Windows legs (nightly and release gate) are post-POC**; the VS Code walkthrough is reviewed manually each release (checklist; VS screenshots are in 03). Time-to-first-deploy measured and recorded.

### 13.3 Tier 2 — Beginner tutorials (US-DOC-02)

Each tutorial targets 15–30 minutes (**testable:** a usability session with ≥ 5 participants per tutorial each release, median completion ≤ 30 min), learning objectives, prerequisites, step-by-step, "what you built", cleanup, links; downloadable finished project in `samples/tutorials/*`.

| # | Tutorial | Covers | Stories |
| --- | ---------- | -------- | --------- |
| B1 | Build your first HTTP API | `dotnet new cfworker-handler`, `[CloudflareWorker]`, `[HttpRoute]`, routes, JSON, responses | HTTP-01…04 |
| B2 | Store data in D1 with SQL | `Env`, `dotnet new cfbinding`/`cfmigration`, `D1Database`, migrations, `[D1Row]`, batch | D1-01…05, ENV-01 |
| B3 | Your first Durable Object | `dotnet new cfdurableobject`, counter, RPC, SQL storage, typed stub | DO-01…05 |
| B4 | Your first Workflow | `dotnet new cfworkflow`, steps, retries, sleep, `NonRetryableException` | WF-01…06 |
| B5 | Bindings, variables and secrets | `Env`, `[Var]`, `[Secret]`, `.dev.vars`, generated config | ENV-01…04, DEP-03 |
| B6 | Test your worker | unit tests with `Cloudflare.Workers.Testing`, D1 fake | TST-01/02 |
| B7 | Deploy with `cf` and CI | deploy, migrations, GitHub Actions | DEP-01…04 |

### 13.4 Tier 3 — Intermediate (US-DOC-03)

How-to guides and concept articles.

| Area | Pages |
| ------ | ------- |
| Durable Objects | SQL vs KV storage; alarms and retries; WebSocket hibernation chat room; input/output gates and `await`; calling DOs from JS Workers; stateful `DurableObject<TState>` |
| Workflows | retries and timeouts; sleep and wait-for-event; determinism and replay; parallel steps; instance management; Durable Functions comparison |
| Triggers | cron (5-field), queue consumers and producers, batching and retries, dead-letter |
| Data | D1 sessions/read replication; batch/transactions; mapping rules and int64; KV and R2 patterns |
| Integration | service bindings and RPC to/from JS; outbound `Fetch`; `HttpClient` adapter and its cost |
| App structure | middleware; logging and `cf observability tail`; configuration and environments (`mode`); `cloudflare.config.ts` customisation |
| Operations | CI/CD with `cf`; staged rollouts; limits and quotas; cost awareness |
| Performance | **Size optimisation** (size report, per-assembly cost, feature switches, AOT trade-off); startup tuning (Lazy only); memory |
| Migration | **Azure Functions / Durable Functions → Cloudflare .NET** (US-DOC-05) including the mapping table (§8), a ported sample, and a checklist |
| Testing | DO harness, Workflow runner, workerd integration tests |

### 13.5 Tier 4 — Advanced and API reference (US-DOC-04, US-DOC-07)

| Section | Content | Source |
| --------- | --------- | -------- |
| **API reference** | Every public namespace/type/member of `Cloudflare.Workers`, `.Testing`, extras | DocFX from XML docs; each type has remarks and a snippet (Should) |
| **MSBuild reference** | All `Cloudflare*` properties and defaults, build diagnostics `CFW2xxx` | §9.1 tables, generated from a properties manifest |
| **Analyzer reference** | One page per `CFW0001…`: description, rationale, example, fix, suppression | `diagnostics/CFWxxxx.md`; CI verifies one page per ID and helpLink resolution |
| **Interop internals** | Frame format, handle lifetime, error mapping, host shim | §6 (condensed) |
| **Architecture** | Request flow diagrams, startup phases, DO/Workflow shims, generated file layout | §3, §9 |
| **AOT and size tuning** | AOT cost model, Webcil vs Data, ICU, trimming roots, ledger | §5 |
| **Troubleshooting** | **AOT trade-offs and symptoms (§13.5.1)**, Error 10021 (startup exceeded CPU time; startup exceeded memory limit; or *"Disallowed operation called within global scope"* — async I/O, timers, random values), Node-compat misdetection (CFW2010), silent epoch clock (`Date.now()` = 0 at module scope; secondary source, verify), cold start after DO/WebSocket wake, 1102 (CPU/memory), **a stateless Worker serves one async .NET call at a time per isolate (DEC-70)**, 503 `X-CFW-Reason: lock-timeout` / `runtime-suspect` (holder never completed; the isolate is recycled and in-flight requests on it fail with 1102), `error code: 1101` or `ok/timeout` on every async call while sync works (a poisoned isolate: a host without the lock), `blockConcurrencyWhile` around managed calls hangs, "code generation disallowed", size budget failures, loader mismatch, `cf` auth/provision errors, local vs remote D1, **the debugger stops at an expected exception in a test (Just My Code: untick "User-Unhandled Exceptions" in the Breakpoints panel)**, **F5 taken by macOS dictation (use Run → Start Debugging or the green play button)** | table: symptom, cause, check, fix |
| **Limits** | Workers limits relevant to .NET (64 MiB, 1 s startup, 128 MB, CPU, subrequests, DO/Workflow/D1 limits) with source links and "last verified" dates | upstream links |
| **Compatibility** | Support matrix (§14.12) | generated |
| **Security** | Secrets, supply chain, SBOM | §11 |

### 13.5.1 AOT: trade-offs and what to do when things go wrong (DEC-66)

**Status:** AOT (`CloudflareAot=true`, `RunAOTCompilation`) is **opt-in and off by default** (confirmed by the user, 2026-11-26). This page is the user-facing documentation content; the numbers are the measured ones from S2 and S9 and each carries its source. `dotnet new cfworker --aot` turns it on; the informational hint `CFW2012` points here.

**Comparison (interpreter, the default, against AOT):**

| | Interpreter (default) | AOT (`--aot`) | Source / status |
| --- | --- | --- | --- |
| Upload size, hello / Orders | 3.10 / 3.62 MiB | 7.17 / 9.45 MiB | S2 §14. Both far inside the 32 MiB budget (Counter AOT 10.79 MiB) |
| Cold CPU p95, Orders | AMS 296, IAD 487 (pooled n = 20) | AMS 117 (−61 %), **IAD 442: −9 to −18 %** | S2 §14. **IAD AOT is one batch of n = 10: provisional** |
| Cold CPU, hello | p95 AMS 76 / IAD 344 | no gain | S2 §14 (hello IAD is one batch of 10: provisional) |
| 1 MiB STJ deserialise | ≈ 0.41 s (225–734 ms across isolates) | 6–19× faster (≈ 37 ms measured once) | S9 §5; S2 §17 |
| Warm CPU p50, Orders | 3.5 ms steady, 12 ms in the first ≈ 10 requests | 1–2 ms | S2 §14 |
| Startup Time (`startup_time_ms`) | p95 ≤ 35 ms | ≈ +25 ms (p95 71, max 98) | S2 §14 |
| Startup gate | 500 ms | 500 ms | §5.2 (one gate for both modes; the S2-derived 60 / 120 and 110 / 200 are reference data) |
| Cold CPU gate | 15 s | 15 s | §5.2 (S2 reference, not a gate: 735 / 915 ms interpreter, 665 / 835 ms AOT, provisional n = 10) |
| Build and publish time | not measured | not measured | **No measurement exists** (S2 did not time builds; the S1 relink took 8.7–11.8 s warm without AOT). Expect AOT to be slower; do not quote a number |
| `wasm-tools` workload | required (the default build relinks, DEC-48) | required | S1 |

**When to turn AOT on:** JSON-heavy or CPU-heavy handlers (large `ReadFromJsonAsync<T>` bodies, big D1 results parsed in .NET); cold-start-sensitive apps in regions where it helps (IAD was the binding region in S2); apps whose CPU time is a cost driver, because the **Workers Paid plan bills by CPU time** (a Cloudflare pricing fact, not measured here). Large payloads are better handled in JS first (DEC-11, DEC-13).

**When to leave it off, or turn it off:** small and hello-class Workers (no measured gain, +4–6 MiB upload); bundles close to the 32 MiB size budget or the platform limit (the Counter AOT is 10.79 MiB); anywhere startup is the binding limit (AOT raises Startup Time); when you need the fastest builds.

**Symptom → what to check or try:**

| Symptom | Check or try |
| --- | --- |
| High CPU time or CPU cost on JSON paths | Turn AOT on (`--aot` or `-p:CloudflareAot=true`) and measure; the `CFW2012` hint appears for STJ projects. Also parse large payloads in JS (DEC-13) |
| Deploy or upload size error (`CFW2001`), or a slow upload | Turn AOT off first (it adds 4–6 MiB), then trim (§5.3); the budget is 32 MiB for both modes |
| Error 10021, or the startup gate fails (`CFW2002`) | **Disable AOT first** (it raises Startup Time by ≈ 25 ms); then trim and move work out of static initialisers (§6.9) |
| Behaviour differs between the AOT and interpreter builds | Reproduce with `CloudflareAot=false`; run both modes in CI (MT-AOT); report the difference with the smallest repro |
| Cold CPU p95 regresses | Compare **per region** against the S2 reference (interpreter 735 / 915 ms, AOT 665 / 835 ms for Orders, not gates); the gate is 15 s CPU; IAD is the binding region; the AOT IAD figure is provisional (n = 10) |
| Unsure which mode a deployed Worker uses | Read `"aot"` in `size-report.json` of the build that was deployed, or the `"aot"` field of the `dotnet.started` startup log line (no clock values are used, DEC-34); the Worker folder itself is ≈ 4–6 MiB larger with AOT |

**CI:** both modes are built and tested (MT-AOT; PT-COLD, PT-COLD-DO, PT-COLD-CHAIN, PT-START per mode with the matching budget line); template tests TT-AOT and the hint test MT-AOT-HINT cover the discoverability measures.

### 13.6 Samples gallery

`samples/`: **Todo** (the **model sample for future examples**, DEC-80: a CRUD "todo" HTTP API on D1 that logs every operation with structured logging; README with run, test and deploy; migrations; unit tests on the D1 fake; a `cf dev` integration test; and a **DX feedback record** `docs/dx-feedback/todo.md`), **Onboarding** (P4: the Workflow sample, needs no D1; its deployed ET-WF leg stays inside the e2e resource list), **HelloWorker** (Quick start), **Orders** (reference: HTTP + D1 + Counter + OrderWorkflow + Queue), **ChatRoom** (DO WebSockets), **JsInterop** (JS Worker calling a .NET DO and vice versa), **CronReport**, **AzureMigration** (before/after pair). Each has README, runs in CI (unit + workerd integration), and is the source of snippets. A gallery page lists samples with "Open in VS Code / `dotnet new`" instructions (Visual Studio instructions, if any, are in 03) and size/startup numbers from the latest CI run.

### 13.7 Docs tests (US-DOC-06; §14.10)

- Snippet compilation (all samples build with warnings as errors).
- Link check (internal and external, with allow-list for rate-limited domains), anchor check.
- API coverage: every public symbol has a reference page (DocFX warnings = errors).
- Diagnostics: one page per `CFW` ID, matching helpLinks.
- Quick start end-to-end execution (§14.9).
- Accessibility: axe checks on a sample of rendered pages (WCAG 2.2 AA).
- Spell check/lint (Vale with Microsoft style package) as non-blocking warnings initially.
- "Verify" admonitions tracked: a CI report lists unresolved ones; release blocked if any remain for items that `cf` GA could have settled.

### 13.8 Workflow, ownership, versioning

- **Docs as code**: PR-based, reviewed by docs lead + one engineer; definition of done includes docs, samples, diagnostics page, changelog line.
- **Ownership**: each area has a named owner (a CODEOWNERS file is post-POC): Quick start/Beginner (docs lead), Reference (engineering), Troubleshooting (support rotation).
- **Versioning**: docs are versioned per minor (`/docs/1.0/`, `/docs/latest/`); preview docs published from main; banner for pre-release; "applies to" metadata.
- **Changelog and breaking changes**: `CHANGELOG.md` and a "What's new" page per release; breaking-change documents per major.
- **Localisation**: Won't (US-DOC-08) — English only; Markdown structure keeps strings extractable.
- **Feedback**: "Was this helpful?" link to GitHub issues template; doc survey for Quick start.
- **Metrics**: time-to-first-deploy, page-level search queries, top troubleshooting hits; reviewed per milestone.

### 13.9 Documentation delivery by phase

| Phase | Docs deliverable |
| ------- | ------------------ |
| P1 | Quick start draft, size policy page, repo contributor guide |
| P2 | B1, B2, B5; bindings reference; deploy section; troubleshooting seed |
| P3 | B3; DO intermediate pages |
| P4 | B4; Workflow intermediate pages; Azure migration mapping |
| P5 | B6, B7; templates & VS Code guide (including the `dotnet new` item-template reference); testing guides |
| P6 | `samples/Todo` README and DX feedback record; Todo and Orders walk-throughs (DEC-80) |
| P7 (post-POC) | Full API reference site, diagnostics pages site, size optimisation guide, CI/CD guide, final Quick start validation |
| P8 (post-POC) | Re-verify every "Verify" item against `cf` GA; freeze 1.0 docs |

## 14. Testing plan

### 14.1 Strategy

- **Test pyramid**: many fast desktop tests (unit, generator, analyzer); a medium layer of MSBuild/SDK and interop contract tests; a thinner layer of in-workerd integration tests; a few end-to-end deploy tests against a **test Cloudflare account**; manual checklists only for what cannot be automated (VS Code walkthrough; Visual Studio UI visuals are in 03).
- **Framework** (DEC-19): **xUnit v3 on Microsoft.Testing.Platform** (modern runner; native `dotnet test` in .NET 11; parallel by default; `Assert` and fixture model; good for source-generator test volumes). MSTest is supported in the user-facing template via a `--test-framework` parameter and covered by TT tests. Justification: xUnit v3 is the widest-used modern choice, MTP-native, and has first-class support for the analyzer/generator test libraries.
- **Snapshots**: Verify for generator output, manifest, config fragment, size reports (normalised), diagnostics.
- **Analyzer/fix tests**: `Microsoft.CodeAnalysis.Testing`.
- **Template tests**: `Microsoft.TemplateEngine.Authoring.TemplateVerifier` (+ build/test/publish of generated output).
- **In-workerd tests**: `vitest` + **`@cloudflare/vitest-plugin`** (v1, 2026-08-19; renamed from `@cloudflare/vitest-pool-workers`, whose old package is at 0.13.x) for JS-side contract tests (e.g. the generated `worker.mjs` classes with stubbed .NET); and a **.NET-driven workerd harness** (`WorkerdFixture`) that publishes the sample Worker, starts `cf dev` on a random port, and exercises it over HTTP/WebSocket. Playwright is used only for docs-site smoke tests if needed.
- **Determinism**: tests use `TimeProvider`/fake time; no sleeps; alarms and workflow sleeps are driven by harness clocks (desktop) or, in workerd, by the plugin's Workflow introspection modifiers (`disableSleeps()`, `disableRetryDelays()`, `mockStepResult()`, `mockStepError()`, `forceStepTimeout()`, `mockEvent()`, `forceEventTimeout()`; use `await using` for isolation) and `runDurableObjectAlarm(stub)`. Workflows declared in `exports` need a test-only `miniflare.workflows` binding (plugin ≥ 1.3.0). `wrangler dev` also supports Workflow pause/resume/restart/terminate locally ([changelog](https://developers.cloudflare.com/changelog/post/2026-03-23-local-dev-instance-methods/)), used by the .NET-driven harness.
- **Naming**: suite IDs (below) are used in CI job names, test traits `[Trait("Suite","UT-D1")]`, and the traceability table (§16).

### 14.2 Layer 1 — Runtime unit tests (CoreCLR, desktop)

Runs `Cloudflare.Workers` with the `TestHostBridge` from `Cloudflare.Workers.Testing`.

| Suite | Scope |
| ------- | ------- |
| UT-HTTP-ROUTE | Route templates, constraints, optional/catch-all, 404/405 and `Allow` header, ambiguity |
| UT-HTTP-MSG | Request/response objects, headers (case-insensitivity), query, cookies, JSON/text/bytes/form bodies, body cap (413) |
| UT-HTTP-MW | Middleware order, `UseWhen`, short-circuit, exceptions → 500 |
| UT-FETCH | Fetch options, response reading, timeouts, redirect, errors; fake fetch |
| UT-CANCEL | Cancellation propagation |
| UT-CRON | Cron trigger context |
| UT-QUEUE | Queue batch ack/retry semantics, producer limits |
| UT-ENV | Binding wrappers (KV/R2/Queue/service), vars, secrets redaction, missing-secret error |
| UT-DI | Generated service wiring, lifetimes, per-invocation scope |
| UT-LOG | JSON format, levels, scopes, exception fields, no secret leakage |
| UT-D1 | Statement bind limits, results/meta, batch atomicity and errors, mappers (all supported types), int64 boundary (2^53), nulls, `DateTimeOffset`/`Guid` text |
| UT-DO-SQL | `Sql.Exec`, cursor API, transactions, rollback, `TransactionSync` |
| UT-DO-RPC | Dispatch tables, argument/return serialisation, typed stubs |
| UT-DO-ALARM | Alarm set/get/delete, retry info |
| UT-DO-WS | WebSocket accept, tags, attachments, message/close/error dispatch |
| UT-DO-STATEFUL | `DurableObject<TState>` load/save semantics (`Data` lazy load, saved after each public call, plain `DurableObject` members still available) |
| UT-WF-STEP | Step API against the simulated runner: memoisation, retry/backoff, timeout, `NonRetryableException`, sleep, waitForEvent (timeout and delivery), re-execution after "hibernation" |
| UT-WF-CLIENT | Create/get/status/pause/resume/terminate/restart/sendEvent on fake binding |
| UT-TEST-KIT | The Testing package itself: KV/R2/Queue fakes semantics vs documented platform behaviour; D1 fake (SQLite) applying `Migrations/*.sql`; DO harness; Workflow runner; `TestHost.InvokeAsync` |

Coverage goal: ≥ 85 % line / 75 % branch on runtime library; 100 % of public API exercised by at least one test (checked by API-usage report).

### 14.3 Layer 2 — Generator snapshot tests

`Cloudflare.Workers.Generators.Tests` with Verify. Each generator has input fixtures (valid, edge, error) and snapshots of generated sources and diagnostics. Suites: **GT-HANDLER** (dispatch/router/middleware), **GT-ENV**, **GT-D1ROW**, **GT-DO**, **GT-WF**, **GT-JSON**, **GT-MANIFEST**, **GT-CONFIG** (the `.ts` fragment is produced by the MSBuild task from the manifest; snapshot of output). Additional checks: **GT-DO compile test** (every generated RPC extension on `DurableObjectStub<T>` resolves without ambiguity or shadowing when called via `env.Counters.GetByName(...)`, **including from a different namespace** than `Cloudflare.Workers.Generated`, relying on the SDK's global using); incrementality (re-running with an unrelated edit yields cached steps), determinism (two runs on different machines/paths produce identical output), compile-clean with `-warnaserror` and trim/AOT analyzers, no reflection usage in generated code (assertion over syntax trees).

### 14.4 Layer 3 — Analyzer and code-fix tests

One suite per diagnostic: **AT-CFW0001 … AT-CFW0018**. Each has positive, negative and edge cases (e.g. `DateTime.Now` inside a step lambda is allowed; `.Result` inside `Task.Run` flagged), code-fix before/after, fix-all, and `.editorconfig` severity override tests. A meta-test asserts every ID has docs page and helpLink.

### 14.5 Layer 4 — Interop contract tests

**Interop contract tests run under workerd only.** A "real .NET WASM runtime inside Node" mode is **dropped**: Node cannot import `.wasm` as a `WebAssembly.Module` or `.bin` as an `ArrayBuffer` the way Wrangler's module rules do, so the same `host.mjs` cannot be driven there. The CT suites run through the `WorkerdFixture` (§14.7), and their pure frame logic is also covered by unit tests on CoreCLR (UT-*). Suites:

| Suite | Scope |
| ------- | ------- |
| CT-FRAME | Frame encode/decode, versioning, malformed frames, large bodies, UTF-8 edge cases; frame JSON read/write with `Utf8JsonReader/Writer` (escapes, surrogate pairs, malformed input); typed-column handoff for results above 8 KB / 32 rows (int/long range checks). A conformance and fuzz suite is the entry condition for the post-POC custom reader/writer (DEC-11 (d)) |
| CT-TYPES | Every supported type round-trip (§6.4): string, bool, int, double, long boundary, byte[], DateTimeOffset, JSON POCO; unsupported-type diagnostics |
| CT-ERRORS | JS exception → typed .NET exception; .NET exception → JS; `NonRetryableException` ↔ `NonRetryableError`; promise rejection mapping; no secret in messages |
| CT-HANDLES | Handle allocation/release; request loop no growth; DO handle release. **Delivered (IMP-79; `tests/Workerd.IntegrationTests/handles.test.mjs`): N = 300 per kind** (fetch, queue, cron, workflow step runs return to 0 live handles; DO RPC and DO fetch hold a constant 14 for 7 live objects), **not the 100 k requests** of the earlier text (CI time) |
| CT-CANCEL | Invocation-end cancellation of `WorkerContext.CancellationToken` (guaranteed); `request.signal` propagation **(not delivered under `cf dev`, IMP-50; deployed: verify)** |
| PT-INTEROP-CALLS | Counts JS↔.NET crossings per scenario (HTTP+D1 ≤ 6); fails on regression |

### 14.6 Layer 5 — MSBuild SDK integration tests

`Sdk.IntegrationTests` run real `dotnet build/publish` in temp directories against fixture projects with a locally packed SDK (`nuget.config` local feed), asserting on binary logs (`-bl`) and output.

| Suite | Scope |
| ------- | ------- |
| MT-SDK-BUILD | Minimal csproj builds/restore offline from local feed; implicit package reference; version-skew error `CFW2006` |
| MT-SDK-DEFAULTS | Effective property values (via `msbuild -getProperty`) match §9.1 table; overrides work |
| MT-SDK-PUBLISH | Output layout (§9.2 tree), determinism (publish twice → identical bytes, hash compare), no forbidden constructs (`cfw-scan`; `CFW2004` raised when fixture introduces `eval`), trim/AOT analyzers produce zero IL2xxx/IL3xxx warnings for template app, secret-free config |
| MT-LOADER-PATCH | **Loader patch set (DEC-64):** every patch P1–P6, P5b and B1 asserts its **exact count per tested runtime version** (no ranges); a fixture runtime-pack file with a changed shape fails the build with `CFW2011` naming patch and file; **post-conditions** (no forbidden construct left, including literal Node `import()`) fail with `CFW2011`; the **capture lint** fails S1's original P2 and P3 and passes the adapted set; a fixture for an untested servicing release proceeds with a `CFW2008` warning only when its counts equal the newest tested baseline, an untested `major.minor` fails with `CFW2008` unless `CloudflareAllowUntestedRuntime=true`; **scheduler-hook assertions A1–A9** (A5/A6 shape-tolerant; A7–A9 exports `runtimeKeepalivePush`, `runtimeKeepalivePop`, `maybeExit`, with negative controls) fail with `CFW2011` on a changed layout; strict `cfw-scan` allow-list pinned by count (`allow-list-count`), the `node-builtin-import` rule and tokenizer `scan-error` cases; scan of the Wrangler bundle matches the stage scan. **Canary (run on every servicing release or preview as it appears): the patching harness plus the functional smoke test** (stage the worker from the new pack, `cf dev`, request hello and an async route); no separate canary test ID |
| MT-SIZE-GATE | Fixture exceeding the budget (default 32 MiB) → `CFW2001`; `Warning` and `Off` modes; per-asset caps; report content and baseline diff |
| MT-TESTREF | Template solution: `dotnet test` works w/o RID flags; publish works afterwards; macOS (POC), Linux where cheap; Windows post-POC |
| MT-CONFIG-VERIFY | Stale committed `cloudflare.dotnet.ts` → `CFW2009` when `CloudflareVerifyGeneratedConfig=true`; up-to-date file passes; local build rewrites it deterministically; template's shipped copy equals a fresh generation |
| MT-LEDGER | Ledger check fails on an unlisted dependency (`CFW2005`) in the Orders closure; **also covers the MEL adapter's dependency closure** (only Logging.Abstractions and the transitive DI.Abstractions allowed; neither may appear in the default bundle) |
| MT-AOT | `CloudflareAot=true` with/without `wasm-tools` (`CFW2003`); size delta recorded against the 32 MiB budget; startup gate 500 ms (nightly); **both modes are built and tested in CI** (the unit and workerd suites run for the interpreter build and for an AOT build of the Orders sample nightly; PT-COLD, PT-COLD-DO and PT-COLD-CHAIN gate CPU at 15 s for each mode and report wall); `size-report.json` and the startup log state `aot` |
| MT-AOT-SWITCH | **AOT/interpreter switching in one directory (IMP-77; Templates.Tests):** AOT, interpreter, AOT, interpreter publishes **without a clean**; each bundle is checked (`CFW2017` clean) and started under `cf dev`; the negative control (the isolation target disabled) fails with `CFW2017` naming `Cloudflare.Workers.bin` and the app assembly |
| MT-IL-GUARD | **`CFW2017` rules (IMP-77):** a planted IL-stripped assembly in an interpreter bundle, an AOT bundle with IL left in CoreLib, `Cloudflare.Workers` or the entry assembly, `extern` methods not counted, and **no false positive on a real publish** |
| MT-AOT-HINT | **`CFW2012` (DEC-66):** reported (severity Info) for a project that declares a `JsonSerializerContext` and has `CloudflareAot` unset; not reported when `CloudflareAot` is `true` or `false`, when `CloudflareAotHint=false`, with `NoWarn=CFW2012`, or for a project with no STJ source generation; never raised as a warning or error (including under `TreatWarningsAsErrors`). **Delivered (IMP-79; `AotHintTests.cs`, `AotHintBuildTests.cs`)** |
| MT-SDK-GUARDS | **Project-shape guards (DEC-14):** `dotnet msbuild -t:Publish` without `CloudflarePublish` → `CFW3001`; with `-p:CloudflarePublish=true` → `browser-wasm` output; `dotnet publish -r osx-arm64` or a RID in the project body → `CFW3002`; `RuntimeIdentifier=browser-wasm` in a build/test → `CFW3003`; `--no-build` across modes documented as unsupported (`NETSDK1047`); the S3 canary `run-all.mjs` runs on every SDK update |

### 14.7 Layer 6 — Workerd integration tests (WASM in the real runtime)

`Workerd.IntegrationTests` (.NET-driven `WorkerdFixture`: publish sample → `cf dev` on random port → HTTP/WebSocket clients; skipped with clear message if Node/`cf` unavailable). Local D1/KV/R2/Queues/DO/Workflows use Miniflare-backed local state. One test per binding and per feature:

| Suite | Scenario |
| ------- | ---------- |
| WT-QUICKSTART | macOS (the POC machine) every PR, Linux where cheap: generate from template, `dotnet publish`, `cf dev`, `curl /hello/Ada` returns the expected body; no Cloudflare credentials needed |
| WT-HTTP | routing, JSON, headers, errors → 500 + log, body cap, cancellation |
| WT-NOCODEGEN | Worker starts without codegen errors; scan; negative test (inject `new Function`) proves detection |
| WT-ASYNC-SEQ | **Timer pump (DEC-65):** ≥ 5 sequential async interop requests (a .NET `Task.Delay`, an awaited JS promise, mixed) on **one isolate**, per entry kind (`fetch`, `queue`, `scheduled`: pump required; DO RPC, DO `fetch`, `alarm()`: pump not needed, asserted; Workflow: under `cf dev` only); **no awaited I/O after the managed call returns**, otherwise the test passes without the pump; fails on *"Worker's code had hung"*; negative test without the pump reproduces the hang |
| WT-ASYNC-PAR | **Overlapping async calls (DEC-69, TR-19):** K = 2, 4, 8, 16 overlapping async calls (equal, uneven, mixed sync/async; timer-only and `fetch`-based), ≥ 50 bursts per cell, on a **stateless Worker** (co-location proven by a per-isolate arrival counter) and a **DO** (RPC and `fetch`); all succeed with correct bodies and **FIFO order**; genuine in-flight client-abort scenarios; a stuck-holder scenario (expects `lock-timeout` / `runtime-suspect` / `lock-reentry`, recycle, healthy probes afterwards); **client abort while a managed call is in flight, then normal calls on the same isolate** (the scheduler-fallback case, `scripts/stuck-deployed.mjs`: no `1101`); recovery probes after each cell; cold-start burst and init-abort. Local `cf dev` runs Worker and DO in one isolate and cannot cancel requests, so cancellation scenarios run **deployed only**. There is no per-DO-class opt-out (DEC-69). Harness basis: `spikes/S10/scripts/{matrix,abort,xawait}.mjs` |
| WT-ASYNC-NEST | **Lock re-entry and lending (DEC-73, TR-25), must pass before P3/P4 exit:** (1) a Workflow with `step.do` callbacks and `Task.WhenAll` of parallel steps completes (no deadlock; callbacks run under the parent ticket); (2) a **sleep or `waitForEvent` longer than `CloudflareHoldTimeoutMs`** does not mark the isolate suspect and does not block other calls (parked time is excluded from the hold timer; a **quiescent run releases the lock** and the counter **`parkedWithMono` is asserted 0**); **the kept-lock case** (a run parks with a pending Mono entry or an outstanding non-step import) keeps the lock, lends it to its own `RunCallback`s and finishes (`wfKept`, `keptWithMono` / `keptWithImports` counted); resume takes the lock back at the head of the FIFO; a suspect runtime while parked rejects `run()` with a retryable error (test hook `POST /__cfw/suspect`); (3) **two Workflow instances in one isolate** interleave without deadlock or re-entry of live calls; (4) a Worker → DO stub call (RPC and `fetch`) where both share the isolate **under `cf dev`**; (5) the same deployed Worker → DO (shared isolate is rare deployed, so the test forces sharing where possible and otherwise asserts the 503 `lock-reentry` path); (6) overlap during the park (S10-style burst of K = 4 while a holder is parked on an outbound call) shows no re-entry of live calls, no stuck holder and FIFO for non-lent calls. If lending is unsafe the DEC-73 fallback is adopted and the test asserts that instead |
| WT-DEAD-RUNTIME | **Dead-runtime recovery (DEC-68):** force a fatal GC abort (small-object growth under a max-heap cap) in a Worker and in a DO; the failing request gets the structured 500, the host recycles the isolate, the next request has a fresh runtime; `ctx.abort()` alone is asserted not to recover; the Workflow case is recorded as untested. **Delivered locally (IMP-79; `dead-runtime.test.mjs`):** poisoned fetch 500 `runtime-dead` and recycle, DO dead and recycled, suspect 503 with `Retry-After: 1`, failed start recovers; **not observable locally:** isolate replacement, `ctx.abort()` not recovering a DO, the Workflow case (§20.4) |
| WT-STARTUP | Lazy mode starts with no global-scope violations (no timers/random/fetch in module scope; scan + workerd run) **with `no_nodejs_compat`/`no_nodejs_compat_v2` set** and the loader taking the shell path (WT-NODECOMPAT below); module scope reads no clock; local `cf workers check` trend recorded. **Delivered (IMP-79; `startup.test.mjs`, `lib/scope-scan.mjs`)** |
| WT-NODECOMPAT | Compat flags from the template keep `process.versions.node` undefined; with Node compat on (negative test) the loader's environment detection is observed; `CFW2010` is raised for a config that re-enables it; **authoritative step:** after `cf build`, read the cf-evaluated config in `.cloudflare/output/v1/config.json` and fail if Node compat is effectively on (covers computed/function-form configs the heuristic scan cannot see). **Delivered (IMP-79; `nodecompat.test.mjs`, MT-NODECOMPAT in `NodeCompatTests.cs`)** |
| WT-D1 | CRUD, batch atomic failure rollback, sessions/bookmark, int64 boundary, migrations applied via `cf d1 migrations apply <DATABASE_ID> --local` (the id, not the name), parity test vs D1 fake (same SQL fixture, same results) |
| WT-KV, WT-R2, WT-QUEUE, WT-CRON | Producer/consumer round trip, ack/retry, cron trigger invocation (**under `cf dev`, scheduled events are triggered through `GET /cdn-cgi/handler/scheduled?cron=<expr>`**; P2 observed) |
| WT-SVC | **Service binding fetch (IMP-72, `samples/Services`; 9 tests under `cf dev`):** URL call, method/headers/body, non-200, the `WorkerRequest` overload, an async callee is lent the caller's ticket (`lendings`, `refusedLends` 0), a sync callee needs none, negative control (lending off: 503 `lock-reentry` after the lock timeout), 24 concurrent relays and plain requests, a forged tag queues. **Deviation (planned → actual): the test uses a self-binding**, because `cf dev` runs one Worker per project, so a binding to a second local .NET Worker (`createTestHarness` multi-Worker) was not available. **Not tested (post-POC):** a deployed cross-Worker call, a second .NET Worker, a binding to a JS Worker |
| WT-DO | RPC, SQL storage persistence across eviction/restart, `TransactionSync` rollback, input-gate ordering (concurrent requests produce serialised increments), unique/named ids, location hint option accepted |
| WT-DO-ALARM | set alarm, fire immediately with `runDurableObjectAlarm(stub)` (DO in the main Worker), retry with `isRetry`, delete |
| WT-DO-WS | hibernation: connect, message, evict/restart, attachment restored, broadcast by tag |
| WT-JS-RPC | JS Worker calls .NET DO methods; .NET calls JS service entrypoint |
| WT-WF | Workflow run, step retries with failing step (`mockStepError`/`disableRetryDelays`), `NonRetryableException`, sleep (`disableSleeps`), restart/terminate/pause/resume (local `wrangler dev` instance methods), status transitions, replay after hibernation does not duplicate side effects; steps/events mocked with `mockStepResult`/`mockEvent` where the test targets orchestration only |
| WT-WF-EVENT | waitForEvent delivery (`mockEvent`), timeout (`forceEventTimeout`), `sendEvent` from client |
| PT-* (smoke) | Memory high-water and requests/sec micro-benchmarks run in this harness (nightly) |

JS-side tests with `@cloudflare/vitest-plugin` (`cloudflare:test`: `env`, `SELF`, `runInDurableObject`, `runDurableObjectAlarm(stub)` (DOs in the main Worker only), `applyD1Migrations`, `introspectWorkflowInstance`/`introspectWorkflow`, `createTestHarness` for multi-Worker tests; [test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/), [test harness](https://developers.cloudflare.com/workers/testing/test-harness/interact-with-workers/)) verify the generated `worker.mjs` shapes against a **stub host** (fast, no .NET), including DO class method surface and Workflow entrypoint behaviour.

### 14.8 Layer 7 — Template tests (US-DX-02, US-DX-09, US-DX-13…18)

| Suite | Scope |
| ------- | ------- |
| TT-PROJECT | TemplateVerifier snapshots for each parameter combination (`--durable-objects`, `--workflow`, `--d1`, `--no-tests`, `--test-framework`); then `dotnet restore/build/test/publish` of generated output; compare file lists; `.gitignore` covers `.dev.vars`, `bin/worker`, `.cloudflare/output` (and does **not** ignore `cloudflare.dotnet.ts`); fresh-clone check: the generated project's `cloudflare.config.ts` loads before any build (e.g. `cf workers types`; verify command) |
| TT-AOT | `dotnet new cfworker --aot` generates `<CloudflareAot>true</CloudflareAot>` and the default does not; the generated README mentions `--aot` and links the trade-offs page (§13.5.1); generated output builds with `wasm-tools` installed (DEC-66) |
| TT-ITEMS | Each item template (`cfworker-handler` for http/cron/queue, `cfdurableobject`, `cfworkflow`, `cfmigration`, `cfbinding` for every `--kind`; `--kind service` generates the `[ServiceBinding]` property) applied with the documented command lines to the project template output; project still builds; analyzers clean; the `Env.<Name>.cs` partial declarations compile with the single `[WorkerEnv] partial class Env`; `cfbinding` with a duplicate env name raises `CFW0009` |
| TT-VSCODE | The generated project contains `.vscode/tasks.json` (tasks `build`, `test`, `test (debug)` (background, `-waitForDebugger`), `publish`, `cf: dev`, `cf: deploy`), `.vscode/launch.json` (attach configuration using `"processName"` equal to the test project's assembly name, not `pickProcess`) and `.vscode/extensions.json` (recommends `ms-dotnettools.csharp`); JSON parses (JSONC); every task command is runnable (`dotnet build/test/publish` succeed; `cf` tasks reference existing scripts; `test (debug)` is a background task with `endsPattern` `Waiting for debugger to be attached`); `--no-vscode` omits them; **the template test classes declare a namespace** (asserted by parsing the generated test sources) |
| TT-IDE | Manual per-release checklist on macOS: VS Code with the C# extension opens the generated project, tasks run, unit-test attach debugging works; Rider lists the templates (Could). Visual Studio is in 03. |

### 14.9 Layer 8 — End-to-end deploy tests (test Cloudflare account)

Run nightly and before release; use **dedicated test account and token with least privilege**; never run on forks.

- **Resource naming**: every resource name is derived from `cfw-e2e-<run-id>-<suffix>` (e.g. Worker `cfw-e2e-1234-orders`, D1 `cfw-e2e-1234-db`). The teardown script deletes **only** names matching the derived pattern recorded in the run manifest, using `cf workers delete --force` (required for non-interactive runs), and removes the Cloudflare Access application and policies created with each deploy (DEC-63): **Worker first, then Access, then verification by exact name with complete paginated listings** (Workers, Access apps, policies, custom domains) and the matching `cf` D1/KV/Queue delete commands (**Queues, queue consumers and Workflows outlive the Worker, and `cf workers delete` fails with error 10064 while a queue consumer exists; order: **detach the Worker as a queue consumer** (`[10064]`: a Worker that consumes a queue cannot be deleted), delete the Worker, then the Workflow (**`cf workflows delete --force`** is needed: a Workflow outlives its Worker, P4), then the Queue (**`[11005]`: a queue cannot be deleted while a Worker binds it**), then Access, then D1; **teardown order with queues: detach consumer → Worker → Workflow → queue → Access → D1**; `cf deploy` auto-provisions Queues and the DLQ**, S5); it verifies deletion by name afterwards and fails the job if any resource remains. Orphan reaper (nightly) removes resources with the `cfw-e2e-` prefix older than 24 h. Credentials are never printed.

| Suite | Scenario |
| ------- | ---------- |
| ET-QUICKSTART | Execute the Quick start commands from a clean environment (CLI path): template → publish → `cf deploy` → `curl /hello/Ada` smoke test → teardown. Records time-to-first-deploy. **Matrix (DEC-39):** deploy leg on label, nightly and at release on macOS (Linux where cheap); **Windows legs are post-POC.** The every-PR run is the local WT-QUICKSTART (no deploy). |
| ET-DEPLOY | Orders sample: deploy, smoke test endpoints, read deploy-reported `startup_time_ms`, size gate vs budget |
| ET-MIGRATE | `cf d1 migrations apply <DATABASE_ID>` (remote is the default; no `--remote` flag); idempotent re-apply |
| ET-SECRETS | `--secrets-file` (JSON and `.env`) / `cf workers secrets update`; check the secret is readable by Worker but absent from logs/config |
| ET-CI | **Not run on the POC machine as YAML** (the YAML is a docs sample, DEC-79): the documented command sequence is executed locally by the E2E script. Run the documented GitHub Actions/Azure Pipelines flow with `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`; `cf build --mode production` + `cf deploy --prebuilt --mode production`; **asserts the recorded mode** (`buildContext.mode` equals `production` in `.cloudflare/output/v1/config.json`) and that deploy without a recorded mode does not pass `--mode` |
| ET-TAIL | `cf observability tail --worker …` captures JSON log lines (US-ENV-11, US-DEP-05) |
| ET-WF | Deployed Workflow: create, wait for event, complete. **ET-WF-REPLAY (P4, run `0gzi6haj`, `eng/e2e/results/p4-wf-0gzi6haj.json`):** an instance sleeping **240 s** ran in **one entry invocation** (wall **244.4 s**, CPU **256 ms** for the whole run including cold start and its steps); each step's side-effect line appears **exactly once**; **no replay was observed** (an earlier run, `0gzeu2aa`: a retried step, an 8 s sleep and a ≈ 10 s event wait, also a single `run()`) |
| ET-DO-LIFECYCLE | Deploy a DO class (`created`), rename it with `RenamedFrom` (`renamed` → `renamedTo`), delete it with `DeletedDurableObject` (`deleted`); each step accepted by the platform and data preserved across the rename; the `[stale_tombstone]` info block is surfaced and the tombstone can then be dropped (DEC-47, US-DO-13) |

### 14.10 Layer 9 — Docs tests

**DT-SNIPPETS** (all snippets compile), **DT-QUICKSTART** (the page's commands extracted and executed = WT-QUICKSTART locally and ET-QUICKSTART with deploy), **DT-LINKS**, **DT-API-COVERAGE** (zero DocFX warnings), **DT-DIAG-PAGES** (one page per `CFW` ID), **DT-A11Y** (axe on rendered site sample; **not run on the POC machine**: it needs a headless browser and the DocFX site, which is post-POC).

### 14.11 Layer 10 — VSIX tests (moved)

The VSIX test layer (VT-NEWPROJ, VT-ADD, VT-BINDING, VT-LAUNCH, VT-A11Y and the manual VS checklist) moved to [03-vs-spec.md](03-vs-spec.md) §6.1 (suite IDs kept).

### 14.12 Performance, size and compatibility

| Suite | Metric | Gate |
| ------- | -------- | ------ |
| PT-SIZE | Per-assembly and total sizes (hello, Orders) vs `eng/size-baseline.json` | > 3 % growth fails PR; budgets (§5.2) fail release |
| PT-START | **Hard gate:** `startup_time_ms` from `cf workers versions get` or the `Worker Startup Time` line (nightly E2E; DEC-34, S5). **Trend only:** local `cf workers check`. *Measured with platform-reported values and the version-reported Startup Time, never in-Worker clocks (S1: they read 0 / do not advance).* | ≤ `CloudflareStartupBudgetMs` = **500 ms**; trend graph; ≥ 15 % local regression opens an issue |
| PT-COLD | **Cold first request, stateless Worker (Lazy, DEC-37):** upload a fresh Worker version, issue the first request, read CPU and wall time from the Workers Logs telemetry query API (`$workers.cpuTimeMs`, `wallTimeMs`; events appear 10–40 s late: poll; check `scriptVersion`; exclude non-fresh isolates); ≥ 10 runs (the P3 legs use n ≥ 30), ≥ 2 regions post-POC (IAD binding; the POC measures one vantage), p95; never in-Worker clocks (S1) | **CPU ≤ 15 s** (50 % of the documented 30 s) for hello and Orders JIT/AOT; wall reported, **not gated** (S2 reference, not gates: hello 520 / 600, Orders 735 / 915, AOT 665 / 835 ms); nightly E2E and release |
| PT-COLD-DO | **Cold DO activation (DEC-41):** fresh version, a **single RPC** to a never-used `idFromName` (fresh name per run). **It measures the CPU of the first CPU-bearing DO event of that one RPC** (the first invocation event of the object that has a CPU time), **never a sum with a second call** (P3, IMP-59: a warm second RPC costs 19–66 ms). Wall is the Worker invocation's wall time (includes ≈ 240 ms platform overhead); the DO event is a separate `jsrpc`/`fetch` event matched by `durableObjectId`; same logs and rules as PT-COLD | **CPU ≤ 15 s**; wall reported, not gated (S2 reference, not a gate: 310 / 760 ms) |
| PT-COLD-CHAIN | **Worker + one cold DO:** fresh version, first Worker request that calls **one** cold DO. **CPU is the Worker invocation plus that one DO's first CPU-bearing event; it is not Worker → DO → DO** (P3, IMP-59: the first leg `0gz3mfuz` summed two RPCs and chained two objects, which gave the superseded IMP-54 numbers); same logs and rules as PT-COLD-DO | **CPU ≤ 15 s** (Worker + that one DO event); wall reported, not gated (S2 reference, not a gate: 510 / 960 ms) |
| PT-HEAP | Memory high-water per isolate for hello, Orders and a DO activation with the S8 defaults; each activation inside its own isolate | **≤ 64 MB** (50 % of the documented 128 MB; read as 64 MiB of linear wasm memory); **delivered (IMP-79; `memory.gate.mjs`, its own CI-3 step, measured locally under `cf dev`): hello, Orders class and DO 32 MiB each**; no 1102 under load test |
| PT-MEM | Memory high-water under load (100 concurrent, 10 k requests), plus the **1 MiB step-output case** (S9) | **≤ 64 MB**; no growth over time (leak); **delivered locally (IMP-79): hello 100 concurrent × 10,000 requests 32 MiB (0 failures, 0 handles left); the 1 MiB workflow step output 55.4 MiB**, stable over 20 runs; the 64 MB gate is not raised, a measurement above it is a finding |
| PT-RPS | Requests/sec and p50/p95 latency of hello and Orders in workerd (informational baseline) | regression > 20 % fails nightly |
| PT-INTEROP-CALLS | Crossings per request | ≤ budget (§6.3) |

**Compatibility matrix** (CI matrix and nightly; **only the macOS arm64 row is run on the POC machine**; see §14.17):

| Dimension | Values |
| ----------- | -------- |
| Dev OS | macOS (arm64) — POC, verified; Ubuntu LTS (x64 and arm64) where cheap; Windows 11 — **post-POC** |
| .NET SDK | 11.0.1xx latest + previous servicing band + next preview (allowed-failure) |
| IDE | VS Code with the C# extension `ms-dotnettools.csharp` (primary, macOS arm64; Windows/Linux via CLI), Rider (Could). Visual Studio rows moved to 03 §6.3 |
| `cf` | latest 1.x, minimum supported 1.x, RC (until GA) |
| Node.js | LTS current + previous |
| Compatibility date | template date, current date − 6 months |
| Wrangler | version pinned by template, latest |

### 14.13 Security tests

**ST-SECRETS** (scan generated files, logs, size report, exceptions for registered test secrets), **ST-NETWORK** (build and generator run with network blocked succeeds; no outbound traffic observed during build), **ST-SBOM** (SBOM present, matches package contents, signature verifies), **ST-DEPS** (vulnerability scan: `dotnet list package --vulnerable --include-transitive`, `npm audit` for template dependencies; ledger diff).

### 14.14 Test data, environments, flake policy

- Fixtures live in `tests/fixtures/` (SQL schema, sample JSON); samples double as fixtures.
- Local developer run: `node eng/test.mjs --layer unit|generators|sdk|workerd|all` (DEC-79; replaces `eng/test.ps1`).
- Flaky tests are quarantined within 24 h with an owner and issue; quarantined tests do not block merge but are tracked; a test flaking > 3 times is rewritten.
- E2E tests are retried once on infrastructure error classes only (HTTP 5xx from Cloudflare API), never on assertion failures.

### 14.15 CI stages and gates (CI-0 … CI-8)

**POC implementation (DEC-79):** the stages CI-0…CI-4 are run by **`node eng/ci.mjs`** on macOS (`--stage CI-1[,CI-2]` selects stages), each step with a **hard timeout** (the child's whole process group is killed on timeout). **In the runner, CI-4 is the template stage:** TT-PROJECT, TT-ITEMS, TT-VSCODE, TT-AOT and WT-QUICKSTART on the generated project (pack → `dotnet new` → publish → `cf dev` → curl); the deployed **E2E suites (ET-*, PT-COLD) are not part of `ci.mjs`**: they run on demand through `eng/e2e/` (they deploy). **Measured (P5, IMP-69): a full local `node eng/ci.mjs` takes about 8 minutes** (about 4 minutes for CI-0…CI-3 in the P2–P4 runs; CI-4 adds a real `--aot` publish of 35 s and network restores). **Per-step hard timeouts (`eng/lib/steps.mjs`):** CI-0 `node --check` 1 min, typecheck `npm ci`/`tsc` 5 min, builds 10 min; CI-1 unit test steps 10 min each; CI-2 pack 15 min, SDK integration tests 40 min; CI-3 publishes 15 min, the ledger check 1 min, workerd tests 30 min; CI-4 TT-ITEMS 40 min, TT-PROJECT/TT-VSCODE/TT-AOT 75 min, WT-QUICKSTART 45 min. The stage table below is the contract, the runner is a local script. A `.gitlab-ci.yml` (the repo remote is `gitlab.cfdata.org`) is an optional example, not a gate. CI-5…CI-8 are post-POC or manual.

| Stage | Contents | Blocks merge | Blocks release |
| ------- | ---------- | :------------: | :--------------: |
| CI-0 Lint/format | build with warnings-as-errors, public API analyzers, `tsc --noEmit` on the host (`// @ts-check`) when TypeScript is installed (optional for the POC), formatting, ledger check | Yes | Yes |
| CI-1 Fast | UT-*, GT-*, AT-*, CT-FRAME/TYPES/ERRORS (run under workerd), DT-SNIPPETS/LINKS | Yes | Yes |
| CI-2 SDK | MT-* (matrix: macOS; Linux where cheap; Windows post-POC), PT-SIZE, PT-INTEROP-CALLS, template TT-PROJECT/ITEMS | Yes | Yes |
| CI-3 Workerd | WT-* (including WT-QUICKSTART) on macOS (POC; every PR) and Linux where cheap, PT-START/MEM (local) | Yes (core subset: WT-HTTP, WT-D1, WT-DO, WT-WF, WT-NOCODEGEN) | Yes (all) |
| CI-4 Templates (POC runner) | TT-PROJECT, TT-ITEMS, TT-VSCODE, TT-AOT, WT-QUICKSTART on the generated project (`tests/Templates.Tests`, also `node eng/test.mjs --layer templates`); needs network access to nuget.org and npm | Yes | Yes |
| CI-4b E2E | ET-* and PT-COLD on test account (`eng/e2e/`, on demand; main, release branches, nightly; PRs from maintainers on label only) | No (nightly alerts) | Yes |
| CI-5 (reserved) | *VSIX stage moved to [03-vs-spec.md](03-vs-spec.md) §6.2 (post-POC)* | — | — |
| CI-6 Docs | docs build, DT-*, accessibility | Yes for docs changes | Yes |
| CI-7 Security | ST-*, SBOM generation; signing verification (**post-POC**) | Yes (ST-SECRETS/ST-NETWORK) | Yes (all; signing post-POC) |
| CI-8 Release | Compatibility matrix full, manual VS Code checklist (macOS), budget lock | — | Yes |

Release exit rule (POC milestone and, post-POC, 1.0): all Must acceptance tests (§16) green on the release candidate commit; zero open P0/P1 defects; budgets met; docs "Verify" items resolved for `cf` and external facts.

### 14.16 Acceptance tests mapped to requirements

Each Must story has at least one **acceptance test** (the suites in §16, named `AC-<story id>` via trait `[Trait("Story","US-D1-02")]`). A CI report lists stories with no passing test; the release gate requires zero for Must stories.

### 14.17 What is not run on the POC machine (DEC-79, DEC-80)

The POC is verified on **one macOS arm64 machine**. These legs are specified but **not run** there, and a "green" POC does not claim them: **Windows** legs; **Linux** legs (run only where cheap); **Azure Pipelines** and GitHub Actions YAML (docs samples, DEC-79); **DT-A11Y** (headless browser and the DocFX site); the **nightly compatibility matrix** (previous SDK band, next preview, `cf` minimum and RC variants, Node previous LTS); Rider; and the CI-5…CI-8 stages. The CT "real .NET WASM in Node" mode does not exist (§14.5). `request.signal` propagation is **(verify)** (DEC-49).

## 15. Project CI/CD and release

**POC scope (DEC-40):** local builds; packages to a local folder feed; VS Code + CLI on macOS; MIT, no CLA. Items marked **post-POC** below are retained for GA.

- **Repository**: single repo, trunk-based; PRs require CI-0–CI-3 and CI-6 as relevant, and one review (two for generators/SDK/interop).
- **Build agents**: the POC runs CI locally on macOS (`eng/ci.mjs`, DEC-79); a hosted pipeline (GitLab at `gitlab.cfdata.org`, or GitHub Actions; Linux, Windows) is post-POC; E2E secrets stay local and are never printed.
- **Versioning**: MinVer/Nerdbank.GitVersioning from tags; pre-releases `-preview.N` from main; **post-POC:** release branches `release/1.x`.
- **Packages**: `dotnet pack` for all NuGet packages (SDK uses `MSBuildSdk` packaging) into the **local folder feed `artifacts/packages`** (POC); templates pack; docs site; SBOM (CycloneDX). **Post-POC:** NuGet author signing, push to nuget.org (VSIX packaging, signing and Marketplace are in 03) with an approval gate, `Cloudflare.Workers.*` prefix reservation under a Cloudflare identity.
- **Release checklist**: compatibility matrix, size baseline update, changelog, docs freeze, "Verify" items resolved, E2E on production-like account, VS Code manual checklist, security scan, tag. **Post-POC:** support policy and 1.0 lock.
- **Servicing**: monthly .NET servicing runtime pack check (the TR-1 canary: patch harness plus functional smoke test; tested-version list `CFW2008`); `cf` and Wrangler minor bumps tested in nightly matrix; compatibility date policy documented.
- **Governance** (CODEOWNERS is **post-POC**): ledger changes require the "perf" label and a second approver; breaking-change process with RFC template in `docs/rfcs/`.

---

## 16. Traceability

Suite IDs are defined in §14. "Spec" refers to sections of this document. Every **Must** story has at least one spec section and one automated test (or, for DOC/DX items, a docs/template test).

### 16.1 Must stories (68)

| Story | Spec | Tests |
| ------- | ------ | ------- |
| US-DX-02 | §9.5, §9.7 | TT-PROJECT, TT-AOT, TT-VSCODE, WT-QUICKSTART, ET-QUICKSTART |
| US-DX-09 | §9.5, §9.7, DEC-55, DEC-56 | TT-VSCODE, TT-IDE |
| US-DX-13 | §9.5, §7.2 | TT-ITEMS, GT-HANDLER |
| US-DX-14 | §9.5, §7.5 | TT-ITEMS, GT-DO |
| US-DX-15 | §9.5, §7.6 | TT-ITEMS, GT-WF |
| US-DX-16 | §9.5, §10.3 | TT-ITEMS, ET-MIGRATE |
| US-DX-17 | §9.5, §7.3, DEC-30 | TT-ITEMS, GT-ENV, AT-CFW0009 |
| US-SDK-01 | §9.1 | MT-SDK-BUILD, MT-SDK-DEFAULTS |
| US-SDK-02 | §9.1, §9.2, DEC-64 | MT-SDK-PUBLISH, MT-LOADER-PATCH, WT-HTTP |
| US-SDK-03 | §5.3, §9.1, DEC-48 | MT-SDK-DEFAULTS, PT-SIZE |
| US-SDK-04 | §5.2, §9.1 | MT-SIZE-GATE |
| US-SDK-07 | §9.1, DEC-14, §12 (S3) | MT-TESTREF, MT-SDK-GUARDS |
| US-SDK-08 | §5.1, §5.5 | MT-LEDGER, ST-DEPS |
| US-HTTP-01 | §7.2, §9.2 | UT-HTTP-ROUTE, GT-HANDLER, AT-CFW0001, WT-HTTP |
| US-HTTP-02 | §7.2 | UT-HTTP-ROUTE, AT-CFW0012 |
| US-HTTP-03 | §7.2, §6.10 | UT-HTTP-MSG, AT-CFW0006, WT-HTTP |
| US-HTTP-04 | §7.2 | UT-HTTP-MSG, WT-HTTP |
| US-HTTP-07 | §7.2, §6.7 | UT-FETCH, CT-ERRORS, WT-HTTP |
| US-TRG-01 | §7.2, §9.4 | UT-CRON, AT-CFW0004, WT-CRON |
| US-TRG-02 | §7.2 | UT-QUEUE, WT-QUEUE |
| US-ENV-01 | §7.3 | UT-ENV, GT-ENV, AT-CFW0009 |
| US-ENV-02 | §7.3, §11.1 | UT-ENV, ST-SECRETS |
| US-ENV-03 | §9.2, DEC-38 | GT-CONFIG, MT-SDK-PUBLISH, MT-CONFIG-VERIFY |
| US-ENV-04 | §9.2, §9.5, §10.5 | TT-PROJECT, ET-DEPLOY |
| US-ENV-05 | §7.3 | UT-ENV, WT-KV |
| US-ENV-07 | §7.2 (Queues limits), §7.3 | UT-ENV, UT-QUEUE (client-side size/batch validation), WT-QUEUE |
| US-ENV-10 | §7.1 | UT-DI, GT-HANDLER, AT-CFW0010 |
| US-ENV-11 | §7.7, §11.4 | UT-LOG, ET-TAIL |
| US-D1-01 | §7.4 | UT-D1, WT-D1 |
| US-D1-02 | §7.4 | GT-D1ROW, UT-D1 |
| US-D1-03 | §7.4 | UT-D1, WT-D1 |
| US-D1-04 | §10.3, DEC-23 | ET-MIGRATE, UT-TEST-KIT, WT-D1 |
| US-D1-05 | §6.4, DEC-27 | UT-D1, CT-TYPES, WT-D1 |
| US-DO-01 | §7.5, §3.3, DEC-72, DEC-74 | GT-DO, AT-CFW0003, WT-DO |
| US-DO-02 | §7.5, DEC-73 | GT-DO, AT-CFW0011, WT-DO, WT-ASYNC-NEST |
| US-DO-03 | §7.5 | UT-DO-RPC, GT-DO, WT-DO |
| US-DO-04 | §7.5 | UT-DO-SQL, WT-DO |
| US-DO-05 | §7.5 | UT-DO-SQL, AT-CFW0013, WT-DO |
| US-DO-06 | §7.5 | UT-DO-ALARM, WT-DO-ALARM |
| US-DO-12 | §3.6, §9.4 | AT-CFW0007, WT-DO |
| US-WF-01 | §7.6, §3.4 | GT-WF, AT-CFW0003, WT-WF |
| US-WF-02 | §7.6, DEC-73 | UT-WF-STEP, AT-CFW0005, WT-WF, WT-ASYNC-NEST |
| US-WF-03 | §7.6 | UT-WF-STEP, WT-WF |
| US-WF-04 | §7.6 | UT-WF-STEP, WT-WF-EVENT |
| US-WF-05 | §7.6 | UT-WF-CLIENT, WT-WF, ET-WF |
| US-WF-06 | §7.6, §6.6 | UT-WF-STEP, CT-ERRORS, WT-WF |
| US-WF-07 | §9.4 (CFW0002 with code fix, CFW0005, CFW0019, CFW0020) | AT-CFW0002, AT-CFW0005, AT-CFW0019, AT-CFW0020 |
| US-RT-01 | §6.1, §6.2, DEC-03, DEC-64, DEC-65, DEC-69, DEC-71, DEC-75 | WT-NOCODEGEN, MT-LOADER-PATCH, WT-ASYNC-SEQ, WT-ASYNC-PAR, WT-ASYNC-NEST, MT-SDK-PUBLISH, WT-STARTUP |
| US-RT-02 | §6.1, DEC-04 | WT-NOCODEGEN, MT-SDK-PUBLISH (CFW2004) |
| US-RT-03 | §3.5, §3.7, §5.2, §6.9, DEC-15, DEC-37, DEC-41, DEC-69, DEC-70 | WT-STARTUP, PT-START, PT-COLD, PT-COLD-DO, PT-COLD-CHAIN, WT-ASYNC-PAR |
| US-RT-04 | §6.6 | CT-ERRORS, UT-D1, UT-HTTP-MW |
| US-RT-06 | §6.8, DEC-48, DEC-67, DEC-68 | PT-MEM, PT-HEAP, CT-HANDLES, WT-DEAD-RUNTIME |
| US-RT-09 | §6.1 (rule 5), DEC-46, §9.1 (CFW2010), S1 | WT-NODECOMPAT, WT-STARTUP, MT-SDK-DEFAULTS |
| US-GEN-01 | §9.2 | GT-HANDLER, GT-ENV, GT-D1ROW, GT-DO, GT-WF, GT-JSON, GT-MANIFEST |
| US-GEN-02 | §9.4 | AT-CFW0001 … AT-CFW0017, DT-DIAG-PAGES |
| US-GEN-04 | §5.1, §9.2 | MT-SDK-PUBLISH (zero IL2xxx/IL3xxx), PT-SIZE |
| US-DEP-01 | §10.1–§10.3 | ET-DEPLOY, ET-QUICKSTART, DT-QUICKSTART |
| US-DEP-02 | §10.3 | ET-MIGRATE |
| US-DEP-03 | §10.3, §11.1 | ET-SECRETS, ST-SECRETS |
| US-DEP-04 | §10.4 | ET-CI |
| US-TST-01 | §14.2 | UT-TEST-KIT |
| US-TST-02 | §14.2, DEC-18 | UT-TEST-KIT, WT-D1 (parity) |
| US-DOC-01 | §13.2, DEC-39 | DT-QUICKSTART, WT-QUICKSTART (macOS every PR, Linux where cheap), ET-QUICKSTART (deploy: label/nightly/release on macOS, Linux where cheap; Windows legs post-POC) |
| US-DOC-02 | §13.3 | DT-SNIPPETS, usability session (median ≤ 30 min, ≥ 5 participants; release checklist) |
| US-DOC-04 | §13.5 | DT-API-COVERAGE, DT-DIAG-PAGES |
| US-DOC-06 | §13.1, §13.7 | DT-SNIPPETS, DT-LINKS |
| US-SEC-01 | §11.1 | ST-SECRETS, MT-SDK-PUBLISH |
| US-SEC-03 | §11.6 | ST-NETWORK |

### 16.2 Should, Could and Won't stories

**Moved to [03-vs-spec.md](03-vs-spec.md) (traceability in its §9):** US-DX-01, 03, 04, 05, 06, 07, 08, 10, 11 (plus US-SDK-07-VS, US-SEC-03-VS, US-DOC-01-VS).

| Story | MoSCoW | Spec | Tests |
| ------- | -------- | ------ | ------- |
| US-DX-12 | Could | §12.8 (deferred investigation; S7 reserved) | Manual |
| US-DX-18 | Could | §9.7 | TT-IDE (Rider list, manual) |
| US-SDK-05 | Should | §9.1 | MT-SIZE-GATE |
| US-SDK-06 | Should | §9.1, §5.3, §13.5.1, DEC-66 | MT-AOT, MT-AOT-HINT, TT-AOT |
| US-SDK-09 | Could | §10.6 | MT-SDK-PUBLISH |
| US-SDK-10 | Won't | DEC-06 | — |
| US-HTTP-05 | Should | §7.2 | UT-HTTP-MSG |
| US-HTTP-06 | Should | §7.2 | UT-HTTP-MW |
| US-HTTP-08 | Should | §6.7, DEC-49 | UT-CANCEL, CT-CANCEL (signal propagation: verify) |
| US-HTTP-09 | Could (deferred, DEC-42) | §6.3 | PT-MEM |
| US-HTTP-10 | Won't | §1 | — |
| US-TRG-03 | Should | §7.2 | UT-QUEUE, GT-HANDLER |
| US-TRG-04 | Won't | §1 | — |
| US-ENV-06 | Should | §7.3 | UT-ENV, WT-R2 |
| US-ENV-08 | Should | §7.3 | WT-SVC, WT-JS-RPC |
| US-ENV-09 | Could | §7.3 | — (separate packages) |
| US-ENV-12 | Should | §7.7, DEC-45, §5.4 | UT-LOG (adapter formatters), UT-ENV, MT-LEDGER |
| US-D1-06 | Should | §7.4 | WT-D1 |
| US-D1-07 | Should | §7.4 | UT-D1 |
| US-D1-08 | Won't | §5.4 | — |
| US-DO-07 | Should | §7.5 | UT-DO-WS, WT-DO-WS |
| US-DO-08 | Should | §7.5 | UT-DO-SQL, WT-DO |
| US-DO-09 | Should | §7.5, §8 | UT-DO-STATEFUL |
| US-DO-10 | Should | §7.5 | WT-JS-RPC |
| US-DO-11 | Should | §7.5 | UT-DO-RPC, WT-DO |
| US-DO-13 | Should | §7.5, DEC-47 | GT-CONFIG (lifecycle snapshots), ET-DO-LIFECYCLE |
| US-WF-08 | Could | §7.6 | UT-WF-STEP |
| US-WF-09 | Should | §7.6 | UT-WF-CLIENT, WT-WF |
| US-RT-05 | Should | §6.3 | PT-INTEROP-CALLS |
| US-RT-07 | Won't | DEC-43 | — |
| US-RT-08 | Won't | DEC-01, §12.8 (S6 reserved) | — |
| US-GEN-03 | Should | §9.4 | AT-CFW0003, AT-CFW0004, AT-CFW0006 (fix tests) |
| US-GEN-06 | Should | §9.4, §8, DEC-60 | AT-CFW0018 (positive/negative cases, fix-all, `[TimerTrigger]` cron conversion) |
| US-GEN-05 | Could | §5.4 | — |
| US-DEP-05 | Should | §10.3 | ET-TAIL |
| US-DEP-06 | Could | §9.1, §10.3 | MT-SDK-PUBLISH |
| US-DEP-07 | Should | §9.1, §6.9, §14.15 | PT-START |
| US-TST-03 | Should | §14.2 | UT-TEST-KIT |
| US-TST-04 | Should | §14.2 | UT-TEST-KIT, UT-WF-STEP |
| US-TST-05 | Should | §14.7 | WT-HTTP |
| US-DOC-03 | Should | §13.4 | DT-SNIPPETS |
| US-DOC-05 | Should | §8, §13.4 | DT-SNIPPETS |
| US-DOC-07 | Should | §13.5, §6.9 | DT-LINKS |
| US-DOC-08 | Won't | §13.8 | — |
| US-SEC-02 | Should (post-POC for public-feed signing) | §11.2 | ST-SBOM |

### 16.3 ID → test location (P5 gate)

Suite IDs that are not literally a test class, file or trait name map to the real location below (IDs that appear verbatim in `tests/`, `eng/` or `samples/` are found by grepping the ID). Paths are repo-relative.

| ID | Location | Coverage |
| --- | --- | --- |
| AT-CFW0001 | tests/Cloudflare.Workers.Generators.Tests/HandlerGeneratorTests.cs | CFW0001 cases |
| AT-CFW0003 | tests/Cloudflare.Workers.Generators.Tests/P2GeneratorTests.cs, tests/Cloudflare.Workers.Generators.Tests/DurableObjectGeneratorTests.cs | CFW0003 cases |
| AT-CFW0006 | tests/Cloudflare.Workers.Generators.Tests/P2bGeneratorTests.cs, tests/Cloudflare.Workers.Generators.Tests/DurableObjectGeneratorTests.cs; tests/Sdk.IntegrationTests/ScopingTests.cs | uncovered type; scope (MT-SCOPE) |
| AT-CFW0009 | tests/Cloudflare.Workers.Generators.Tests/P2GeneratorTests.cs, tests/Cloudflare.Workers.Generators.Tests/P2bGeneratorTests.cs; tests/Templates.Tests/items.test.mjs | duplicate env name incl. `cfbinding` |
| AT-CFW0010 | tests/Cloudflare.Workers.Generators.Tests/P2GeneratorTests.cs, tests/Cloudflare.Workers.Generators.Tests/HandlerGeneratorTests.cs | service registration |
| AT-CFW0011 | tests/Cloudflare.Workers.Generators.Tests/DurableObjectGeneratorTests.cs | RPC signature |
| AT-CFW0012 | tests/Cloudflare.Workers.Generators.Tests/HandlerGeneratorTests.cs | route conflicts |
| AT-CFW0017 | tests/Cloudflare.Workers.Generators.Tests/P2GeneratorTests.cs | `decimal` in `[D1Row]` |
| CT-CANCEL, UT-CANCEL | tests/Workerd.IntegrationTests/http.test.mjs ("the invocation's token fires when the invocation ends, exactly once, also when the client has gone away") | invocation-end cancellation only; `request.signal` not delivered under `cf dev` (IMP-50); no CoreCLR unit test with that ID |
| CT-ERRORS | tests/Workerd.IntegrationTests/http.test.mjs (unhandled exception: 500 problem+json, one error log entry); tests/Cloudflare.Workers.Tests/D1Tests.cs (`D1Exception`) | partial |
| CT-TYPES | tests/Cloudflare.Workers.Tests/D1Tests.cs (`Int64_beyond_2_pow_53_is_rejected_on_bind_and_throws_when_read`, the bind and read cases) | partial (long boundary and D1 types) |
| ET-CI | eng/e2e/scenarios/quick.mjs (`npm run deploy` is the documented command sequence) | run locally, DEC-79 |
| ET-DEPLOY | eng/e2e/scenarios/hello.mjs, eng/e2e/scenarios/orders.mjs | deployed legs |
| MT-AOT | tests/Sdk.IntegrationTests/DefaultsTests.cs (`CloudflareAot` default); tests/Templates.Tests/aot-switch.test.mjs (MT-AOT-SWITCH); tests/Templates.Tests/project.test.mjs (TT-AOT: a real `--aot` publish) | partial: the AOT size and startup budgets are not asserted |
| MT-TESTREF | tests/Sdk.IntegrationTests/ScopingTests.cs (a test project references the Worker project and builds); tests/Sdk.IntegrationTests/BuildTests.cs (`A_minimal_project_restores_offline_from_the_local_feed_and_builds_on_the_host`) | host build |
| PT-SIZE | tests/Sdk.IntegrationTests/PublishTests.cs and tests/Sdk.IntegrationTests/tools/report-config.test.mjs (size report); tests/Sdk.IntegrationTests/ToolTests.cs (MT-SIZE-GATE) | partial: no baseline-diff gate |
| PT-START | eng/e2e/scenarios/hello.mjs (version-reported `startup_time_ms`) | deployed leg |
| ST-DEPS | eng/ledger-check.mjs (MT-LEDGER) | ledger |
| ST-NETWORK | tests/Sdk.IntegrationTests/BuildTests.cs (`A_minimal_project_restores_offline_from_the_local_feed_and_builds_on_the_host`) | offline restore and build |
| ST-SECRETS | eng/e2e/lib/leaks.mjs (ET-SECRETS); tests/Orders.Tests and tests/Workerd.IntegrationTests (Orders secret tests) | leak scan and constant-time compare |
| UT-HTTP-MW | tests/Jobs.Tests/KvR2Tests.cs (`Middleware_wraps_every_matched_route_and_UseWhen_only_the_kv_routes_and_404s_bypass_it`) | middleware |
| WT-DO-ALARM | tests/Workerd.IntegrationTests/do.test.mjs ("alarms: SetAlarmAsync fires AlarmAsync …") | alarms |

**IDs cited in §16 with no test yet (not invented here):** `DT-API-COVERAGE`, `DT-DIAG-PAGES`, `DT-LINKS`, `DT-QUICKSTART`, `DT-SNIPPETS` (docs site post-POC, §20.4), `PT-INTEROP-CALLS`, `ST-SBOM`, `TT-IDE` (manual checklist), `UT-DO-STATEFUL`, `UT-DO-WS`, `WT-DO-WS` (deferred features, §20.4), `WT-JS-RPC`. **Delivered in the final gate (IMP-79):** `CT-HANDLES` (`tests/Workerd.IntegrationTests/handles.test.mjs`), `MT-AOT-HINT` (`tests/Cloudflare.Workers.Generators.Tests/AotHintTests.cs`, `tests/Sdk.IntegrationTests/AotHintBuildTests.cs`), `PT-HEAP` and `PT-MEM` (`tests/Workerd.IntegrationTests/memory.gate.mjs`, `handles.test.mjs`), `WT-DEAD-RUNTIME` (`dead-runtime.test.mjs`), `WT-NODECOMPAT` (`nodecompat.test.mjs`; `tests/Sdk.IntegrationTests/NodeCompatTests.cs`), `WT-STARTUP` (`startup.test.mjs`).

## 17. Open questions

### 17.1 Resolved

| OQ | Answer / decision | Source |
| ---- | ------------------- | -------- |
| OQ-1 NuGet prefix and ownership | This is a **POC**: local folder NuGet feed; POC IDE support is VS Code + `dotnet new` (VSIX post-POC, 03); the prefix will be owned by a Cloudflare identity later (post-POC); **not reserved now**. GA-only work labelled post-POC | User decision; DEC-40 |
| OQ-2 Licence | **MIT**, no CLA for the POC | User decision; DEC-40 |
| OQ-3 SDK to layer on | `Microsoft.NET.Sdk.WebAssembly` (used by `wasmbrowser`; `blazorwebworker` uses `Microsoft.NET.Sdk.Razor`). `Sdk.props` forces `browser-wasm` when RID is empty → DEC-14; wrapper-SDK mechanics proven in S3 | [browser.0.csproj](https://github.com/dotnet/runtime/blob/main/src/mono/wasm/templates/browser/browser.0.csproj), [Sdk.props](https://github.com/dotnet/sdk/blob/main/src/WasmSdk/Sdk/Sdk.props); S3 |
| OQ-4 DO isolate sharing | Not guaranteed either way: **S2 saw 2 of 90 .NET DO activations share an isolate, S8 saw 12 of 12 separate**; rate not established; per-instance state must not live in statics (DEC-41) | User decision; DEC-41; S2, S8 |
| OQ-5 Time-skipping in tests | `@cloudflare/vitest-plugin` v1 Workflow introspection modifiers, `runDurableObjectAlarm`, `createTestHarness`; `wrangler dev` Workflow instance methods | §12.0.1; test-API docs |
| OQ-6 `cf` details | `--secrets-file` JSON or `.env`; `cf d1 create --name`, `cf d1 list`; `cf workers delete --force`; DO lifecycle states; workflow/queue/DO config shapes; module rules not in builder API. **Resolved by S5:** `startup_time_ms` source (DEC-34), CompiledWasm/Data defaults (no `wrangler.config.ts`; Build Output v1), import of `cloudflare.dotnet.ts`. **Residual:** `cf workers secrets update` full flags (docs task) | §12.0.1; S5 |
| OQ-7 Workers runtime behaviours | `FinalizationRegistry` on (`enable_weak_ref`) and **proven to run finalizers in workerd (S1)**; `request.signal` (compat ≥ 2026-11-17); `import.meta.url` via module registry; Node compat default-on for compat ≥ 2026-08-04 → DEC-46; **loader behaviour under the flags and under masking proven (S1)**: flags → shell path; Node compat on → Node path, still initialises | [compat flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/); [spike-s1-result.md](spike-s1-result.md) §4b, §4h |
| OQ-8 Memory snapshots | **None from Cloudflare** for now; US-RT-07 → Won't; startup is a permanent constraint | User decision; DEC-43 |
| OQ-9 Streaming bodies | Deferred (US-HTTP-09 Could); valuable later for WebSocket support | User decision; DEC-42 |
| OQ-10 VS support and publisher | VS 2026 only; VS 2022 → Won't (US-DX-10); no publisher, side-loaded local `.vsix`, signing optional. **All VS/VSIX work is post-POC and lives in [03-vs-spec.md](03-vs-spec.md)** | User decision; DEC-44, DEC-54 |
| OQ-11 Queue defaults and limits | Documented in §7.2 (`retry_delay` default still unconfirmed) | [limits](https://developers.cloudflare.com/queues/platform/limits/), [configure](https://developers.cloudflare.com/queues/configuration/configure-queues/) |
| OQ-12 MEL adapter | **In the POC**: ConsoleLogger-modelled provider with JSON and simple formatters over Abstractions only (not Logging.Console); story US-ENV-12 (Should) | User decision; DEC-45 |
| OQ-13 STJ size/memory | **Resolved (S9):** +599 KB raw / +208 KB gzip with three root types (S1 one record: +409 / +136); no memory blocker (1 MiB operation: 14–20 MB managed); CPU is the cost (DEC-11); STJ stays Accept | [spike-s9-result.md](spike-s9-result.md); DEC-11 |
| OQ-14 Heap property names and values | **Resolved (S8):** property names by docs (§6.8); `nursery-size=2m`, default initial heap (≤ 64), no max cap, no soft limit (DEC-67) | §12.0.1; S8; DEC-48 |
| OQ-15 `startup_time_ms` source | **Resolved (S5):** `cf workers versions get <id or latest> --worker <name>` (JSON) or the `Worker Startup Time: N ms` line of `cf deploy` / `cf workers versions create`; `cf workers check` does not report it (DEC-34) | S5 |
| OQ-18 `MONO_GC_PARAMS` on wasm | **Resolved (S8):** applies; `nursery-size=2m` is the default and the only effective key (DEC-67) | S8 |
| OQ-23 Partial-eager | **Resolved (S2):** instantiate is < 2 % of init; partial-eager closed, Eager rejected (DEC-15) | S2 |
| OQ-24 Concurrency | **Resolved (S10 round 3):** overlapping async calls fail on stateless Workers and not (as measured) in a DO; the per-isolate call lock with scheduler fallback (DEC-69) is Settled for Worker `fetch` and DO. `alarm`, `queue`, `scheduled` and Workflow concurrency remain untested (OQ-31) | S10 |
| OQ-30 C1/C2 of DEC-69 | **Resolved (S10 round 3):** final-build soaks (3,000 local and 3,900 deployed K = 16, 400 K = 64) with 0 stuck holders; every failure is the intended `1102` recycle (36 of 42 attributed, none on a never-affected neighbour; 6 unattributed); **no per-DO-class opt-out** | S10 |
| S1 questions (§12.1 items 1–8) | All answered; see the S1 result: patch set not user `instantiateWasm` (DEC-03, DEC-64); `cfw-scan` on real artifacts (DEC-50 corrected); flags vs masking (DEC-46); Debug vs Release; global-scope audit and Eager rejected (DEC-15); Webcil vs `.bin` (DEC-17); sizes (§5.2, DEC-33); handle release (TR-2) | spike-s1-result.md §9 |

### 17.2 Still open

| # | Question | Needed by |
| --- | ---------- | ----------- |
| OQ-9 | Streaming body and `ReadableStream` interop design (deferred; relevant to later WebSocket support) | post-POC |
| OQ-16 | `retry_delay` default for Queue consumers (unconfirmed) | P2 |
| OQ-17 | *Moved to [03-vs-spec.md](03-vs-spec.md) §8 (ID kept): Add-submenu placement ID, Project Query file-creation stability, VSIX-delivered templates (S4).* | post-POC |
| OQ-19 | Which Cloudflare identity will own the `Cloudflare.Workers.*` prefix and when (post-POC) | post-POC |
| OQ-22 | Whether `cf deploy` templates should offer optional Cloudflare Access (self-hosted app + policy) provisioning post-POC, given the test account's deny-all default (error 1050; DEC-63) | post-POC |
| OQ-25 | Culture-dependent behaviour under ICU / `HybridGlobalization` was not exercised, and Webcil with many assemblies (deploy-validation cost of many CompiledWasm wrappers) was not tested | S2 / post-POC |
| OQ-27 | What fraction of DO activations share an isolate (S2: 2 of 90; S8: 12 of 12 separate isolates; S10: all deployed DO runs one DO per isolate)? | post-POC measurement |
| OQ-28 | **VS Code half resolved (2026-11-26, observed by the user):** attach by `processName`, breakpoint hit, Test Explorer works (§9.5). **Still open:** does the Linux publish (CFW3001–3003 guards) pass outside a TLS-intercepting proxy? | before the template ships |
| OQ-29 | Dead-runtime recovery for a **Workflow** entry and DO storage across the recycle are untested (DEC-68, TR-20); bystander effect on the recycled isolate is **observed** (S10; TR-23) | post-POC |
| OQ-31 | Concurrency for `alarm`, `queue`, `scheduled` and Workflow steps (not tested in S10); I/O after an orphaned call; why workerd treats foreign and own-context promises differently | post-POC |
| OQ-32 | Does a JSExport on a library-assembly `Entry` survive trimming and stay reachable from the host (DEC-71)? Does `runMain()` return after `Main` returns without ending the runtime, and does the trimmer keep the `[ModuleInitializer]`? Fallback: a source-file shim shipped by the SDK | P1 exit item |
| OQ-33 | Is lock lending (DEC-73) safe against S10-style overlap? Decided by WT-ASYNC-NEST | P3 |
| OQ-26 | Re-check the Emscripten `convertJsFunctionToWasm` (`addFunction`) residue in `cfw-scan` wherever `addFunction` can be reached | when first reachable |

## 18. References

Verified 2026-11-25 unless noted.

**Cloudflare Workers platform**
- Workers limits — https://developers.cloudflare.com/workers/platform/limits/
- WebAssembly in Workers — https://developers.cloudflare.com/workers/runtime-apis/webassembly/
- Wrangler bundling / module rules — https://developers.cloudflare.com/workers/wrangler/bundling/
- Python Workers (precedent only; Cloudflare memory snapshots are not available for .NET, DEC-43) — https://blog.cloudflare.com/python-workers/ ; https://developers.cloudflare.com/workers/languages/python/how-python-workers-work/
- workers-rs — https://github.com/cloudflare/workers-rs
- Durable Objects: https://developers.cloudflare.com/durable-objects/api/base/ · /api/state/ · /api/sqlite-storage-api/ · /api/alarms/ · /best-practices/websockets/
- Workflows: https://developers.cloudflare.com/workflows/build/workers-api/ · /build/rules-of-workflows/ · /build/sleeping-and-retrying/ · /build/events-and-parameters/ · /reference/limits/
- D1: https://developers.cloudflare.com/d1/worker-api/d1-database/ · /worker-api/prepared-statements/ · /worker-api/return-object/ · /best-practices/read-replication/ · /platform/limits/
- Testing: `@cloudflare/vitest-plugin` — https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/ · https://developers.cloudflare.com/workers/testing/test-harness/interact-with-workers/ · https://developers.cloudflare.com/changelog/post/2026-03-23-local-dev-instance-methods/
- How Workers works — https://developers.cloudflare.com/workers/reference/how-workers-works/
- Compatibility flags — https://developers.cloudflare.com/workers/configuration/compatibility-flags/
- Queues limits and configuration — https://developers.cloudflare.com/queues/platform/limits/ · https://developers.cloudflare.com/queues/configuration/configure-queues/

**Spike evidence**
- [spike-s1-result.md](spike-s1-result.md) — S1 loader on workerd (commit `d3c6c20`)
- [spike-s2-result.md](spike-s2-result.md) — S2 startup and cold start
- [spike-s3-result.md](spike-s3-result.md) — S3 project shape
- [spike-s5-result.md](spike-s5-result.md) — S5 `cf` + Wrangler bundling
- [spike-s8-result.md](spike-s8-result.md) — S8 heap and GC sizing
- [spike-s9-result.md](spike-s9-result.md) — S9 JSON memory footprint
- [spike-s10-result.md](spike-s10-result.md) — S10 concurrent async invocations (complete; DEC-69 Settled for `fetch` and DO)
- [spike-s11-result.md](spike-s11-result.md) — S11 loader-patch fragility across runtime versions
- [S10-workerd-bug.md](S10-workerd-bug.md), [S10-dotnet-runtime-bug.md](S10-dotnet-runtime-bug.md) — draft upstream reports (the user files them)

**`cf` CLI** (1.0 release candidate)
- https://developers.cloudflare.com/cf/agents/ · /cf/ · /cf/projects/ · /cf/projects/cloudflare-config/ · /cf/wrangler/ · /cf/wrangler/migrate/ · /cf/wrangler/reference/ · /cf/ci/

**.NET 11 and WebAssembly**
- .NET 11 announcement — https://devblogs.microsoft.com/dotnet/announcing-dotnet-11
- .NET 11 runtime what's new — https://learn.microsoft.com/en-us/dotnet/core/whats-new/dotnet-11/runtime
- CoreCLR-WASM tracking — https://github.com/dotnet/runtime/issues/121511
- WASI — https://github.com/dotnet/runtime/issues/65895
- .NET on Web Workers — https://learn.microsoft.com/en-us/aspnet/core/client-side/dotnet-on-webworkers?view=aspnetcore-10.0
- JS interop — https://learn.microsoft.com/en-us/aspnet/core/client-side/dotnet-interop?view=aspnetcore-10.0
- Loader API — https://raw.githubusercontent.com/dotnet/runtime/main/src/mono/browser/runtime/dotnet.d.ts ; features — https://github.com/dotnet/runtime/blob/main/src/mono/wasm/features.md
- Loader sources (assets.ts, run.ts, startup.ts, globals.ts, polyfills.ts) — https://github.com/dotnet/runtime/tree/main/src/mono/browser/runtime/loader
- Jiterpreter — https://github.com/dotnet/runtime/blob/main/docs/design/mono/jiterpreter.md
- Size/startup reference (secondary source) — https://procoding.hr/blog/blazor-webassembly-size-startup
- .NET trimming options and feature switches — Microsoft Learn ".NET trimming options" (property names as exercised in the S1/S2 builds; see §9.1)
- WebAssembly SDK and heap: https://github.com/dotnet/runtime/blob/main/src/mono/wasm/templates/browser/browser.0.csproj · https://github.com/dotnet/sdk/blob/main/src/WasmSdk/Sdk/Sdk.props · https://github.com/dotnet/runtime/blob/main/src/mono/browser/browser.proj · https://github.com/dotnet/runtime/blob/main/src/mono/browser/build/BrowserWasmApp.targets · https://github.com/dotnet/runtime/blob/main/src/mono/mono/sgen/sgen-gc.c
- VS extensibility references: see [03-vs-spec.md](03-vs-spec.md).
- Custom `dotnet new` templates — https://learn.microsoft.com/en-us/dotnet/core/tools/custom-templates

**Azure Functions and Durable**
- Isolated worker guide — https://learn.microsoft.com/en-us/azure/azure-functions/dotnet-isolated-process-guide
- Durable Functions isolated overview — https://learn.microsoft.com/en-us/azure/durable-task/durable-functions/durable-functions-dotnet-isolated-overview
- Entities — https://learn.microsoft.com/en-us/azure/durable-task/common/durable-task-entities
- Code constraints — https://learn.microsoft.com/en-us/azure/durable-task/common/durable-task-code-constraints
- Error handling — https://learn.microsoft.com/en-us/azure/durable-task/common/durable-task-error-handling
- durabletask-dotnet — https://github.com/microsoft/durabletask-dotnet



## 19. Changes in v0.6 to v0.11

Based on `9dfc6af..HEAD`.

| Version | Change |
| --------- | -------- |
| v0.5 | VS/VSIX extracted to [03-vs-spec.md](03-vs-spec.md) (DEC-54); POC DX = VS Code + `dotnet new` (DEC-55, DEC-56); item templates and `.vscode` assets (§9.5, §9.7); S4 reserved for 03; DEC-57 pointer; VT-*/CI-5 pointers; traceability recomputed (68 POC Musts) |
| v0.6 | API identity (DEC-58) with the confirmed naming map; DEC-10, 33, 49, 55 amended; `DurableObject<TState>` (DEC-59, `Data`); porting analyzer `CFW0018` (DEC-60, US-GEN-06); `cfworker-handler` (DEC-61); §8 mapping table now Azure → Cloudflare names; suites GT-HANDLER, UT-DO-STATEFUL |
| v0.6 fix round | Quick start uses `[HttpRoute]` and `Hello.Worker.Handlers`; §8 table made one contiguous table; abstract `DurableObject` constructor declared; architecture diagram border aligned; `VisualStudio.Tests/` replaced by a pointer to 03; samples gallery says "Open in VS Code"; **Windows legs post-POC** (DEC-39 amended; matrix, CI-2, build agents, MT-TESTREF, S3 exit); spike outputs rule (DEC-62: `spikes/SX/`, `specs/spike-sX-result.md`, `spikes/shared/`, code kept); **Access-on-deploy** test-account rule (DEC-63; OQ-22) |
| v0.7 | S1 results folded in ([spike-s1-result.md](spike-s1-result.md); 15 proposals): loader patch set as a packaging step (DEC-64, `CFW2011`, MT-LOADER-PATCH); timer pump (DEC-65, WT-ASYNC-SEQ, TR-18); Lazy-only startup (DEC-15; `CloudflareStartup` removed; partial-eager is an S2 item); `wasm-tools` prerequisite and relink default (DEC-48, `CFW2003`); measured sizes (§5.2, BCL table); measurement methodology (DEC-34/37, PT-*); DEC-03, 04, 16, 17, 29, 33, 46, 50, 63 amended; §4.1 spikes layout; TR-1/2/10/13 statuses; §6.1 rewritten; §17 updated |
| v0.8 | **S2, S3, S5, S8, S9 results folded in** ([S2](spike-s2-result.md), [S3](spike-s3-result.md), [S5](spike-s5-result.md), [S8](spike-s8-result.md), [S9](spike-s9-result.md)). §5.2 rewritten: final cold budgets (hello 520/600, Orders JIT 735/915, AOT 665/835, DO 310/760, chain 510/960), startup gate 60/120 (AOT 110/200), AOT size budgets, S8 memory calibration, **Paid plan baseline** with the limits URL. **New DECs:** DEC-66 (AOT opt-in), DEC-67 (heap/GC defaults), DEC-68 (dead-runtime recovery). **Amended DECs:** 05, 06, 07, 11 (JSON paths), 13 (typed-column handoff), 14 (Settled; A′; CFW3001–3003; MTP runner; `.slnx`), 15 (partial-eager closed), 16 (Paid baseline), 29 (module defaults confirmed; no `wrangler.config.ts`), 34 (startup source), 37 (final budgets), 41 (2 of 90 / 12 of 12), 43, 47 (observed lifecycle output; export-only-classes rule), 48, 65 (per entry kind). **New diagnostics** CFW3001–CFW3003; **new TRs** TR-19 (concurrency), TR-20 (dead runtime), TR-21 (JSON CPU); TR-3/11/12/14/15/18 updated; **new tests** WT-ASYNC-PAR, WT-DEAD-RUNTIME, MT-SDK-GUARDS; PT-COLD*/PT-MEM/CT-FRAME/MT-AOT/ET-DO-LIFECYCLE/WT-ASYNC-SEQ amended. `wrangler.config.ts` replaced by Build Output v1 everywhere; `VSTEST_HOST_DEBUG` replaced by the `-waitForDebugger` task; startup-log `"ms": N` removed; runtime JS 0.42 MB; teardown handles queue consumers, Queues and Workflows. **S10 added to §12** (concurrent async invocations; in review, results folded separately). OQ-13/14/15/18/23 resolved; OQ-24 narrowed to S10; OQ-27–29 added |
| v0.8 fix round | Review fixes: restored the corrupted header row; ICU +35 ms marked confounded (DEC-48); AOT p95 range −9 to −18 % and AOT budget 665/835 marked provisional (n = 10); duplicate §6.8 bullets removed; PT-START and the `long` row repaired; `CFW2011` in §11.3; teardown pointer §14.9; stale est./S1 text replaced by measurements; §12.8 before §12.9; spike evidence list completed; hello wall 600 explained; WT-QUICKSTART/DEC-39/CI-3 aligned to macOS every PR; OQ-27 reworded |
| v0.9 | **S10 folded in** ([spike-s10-result.md](spike-s10-result.md); 9 proposals; defaults lock timeout 30 s, hold timeout 60 s (provisional, not measured), per S10's recommendation). **S3 VS Code UI observed (2026-11-26):** `launch.json` attaches by `processName`, template test classes declare a namespace, OQ-28 VS Code half resolved (Linux publish still open). **AOT decision confirmed; trade-offs documented (2026-11-26):** DEC-66 confirmed by the user; `--aot` template option (TT-AOT); hint `CFW2012` (Info, MT-AOT-HINT, `CloudflareAotHint`); trade-offs and symptom table §13.5.1; `aot` in `size-report.json` and the startup log. **v0.9 review fixes:** DO-isolate wording ("usually"), DEC-15 shared-init wording and 112/112, §16.1 US-RT-03 row, duplicate text, DEC-41 italics, DEC-69 cause wording. **New:** DEC-69 (per-isolate .NET call lock `mutexfifo`, all entry kinds, **provisional on C1/C2**), DEC-70 (serialisation cost; scale by isolates), TR-22 (serialisation), TR-23 (recycle bystander), TR-24 (unexplained platform behaviour), OQ-30, OQ-31, properties `CloudflareLockTimeoutMs`/`CloudflareHoldTimeoutMs`, 503 `X-CFW-Reason` (`lock-timeout`, `runtime-suspect`, `lock-reentry`), §5.2 throughput limitation. **Amended:** DEC-15 (concurrent first requests share the init promise), DEC-41 (stateless isolates are shared; DO lock), DEC-64 (scheduler-hook assertions A1–A6 under `CFW2011`), DEC-65 (pump plus lock plus idle-aware linger), DEC-68 (bystander effect observed; suspect reuses the flag), TR-19 (mitigated, provisional), WT-ASYNC-PAR (defined), MT-LOADER-PATCH, §3.6, §6.1 4b, §6.6, troubleshooting list, OQ-24 resolved (provisional), OQ-29, §12.9 status "complete; recommendation provisional (C1, C2)"; header table blank line fixed |
| v0.10 | **S10 round 3 and S11 folded in** ([S10](spike-s10-result.md) §14–§15, [S11](spike-s11-result.md) §12). **DEC-69 Settled for Worker `fetch` and Durable Objects** (other entry kinds OQ-31): C1/C2 closed on the final build (3,000 local and 3,900 deployed K = 16 bursts, 400 K = 64; 0 stuck holders; every failure the intended `1102` recycle), **scheduler fallback** (exact-refusal catch, balanced keepalive, `ExitStatus` counted into DEC-68), build stamp checked at deploy, **no per-DO-class opt-out**; limits stay in the DEC row (two unexplained earlier events, untested 60 s hold default, init-abort coldness). **DEC-64:** exact counts per tested version, post-conditions, capture lint with limits, P5b, **assertions A1–A9**, distribution model (patch in place + tested-version list + CI canary; pre-patched files only as a fallback). **`CFW2008` extended** (untested `major.minor` error unless `CloudflareAllowUntestedRuntime=true`; untested servicing release warning), `CFW2004` widened (`node-builtin-import`), `CFW2011` widened. **New S11 entry (§12.10).** TR-1, TR-19, TR-23, TR-24 (upstream links), MT-LOADER-PATCH, WT-ASYNC-PAR updated; OQ-24 and OQ-30 resolved; DEC-48 note (prebuilt-glue host behaviour not run); header lists the two draft upstream reports. **v0.10 review fixes:** stale "provisional" at §3.6 removed; TR-22 mitigation aligned (no per-DO-class opt-out); §6.1 rule 2 patch table now per tested version with P5b and the single definition of the patch set; TR-23 evidence labelled by build; allow-list keyed by tested version; .NET 10 not a supported target; initial tested-version list (.NET 11.0.0) in DEC-64 and `CFW2008` |
| v0.11 | **Implementation-ready (DEC-71…DEC-80).** **New DECs:** DEC-71 (interop marshalling: `Task`/`Task<int>`/`Task<string>` only, result ids with `TakeResult`/`TakeBytes`/`TakeI32`/`TakeF64`/`TakeStr`/`TakeSchema`, `Entry` in `Cloudflare.Workers.dll`, library-JSExport trimming to be proven in P1), DEC-72 (`WorkerEnv` base, `WorkerContext.EnvBase` plus a C# 14 `Env` extension property, DO and Workflow take `Env` by constructor), DEC-73 (lock re-entry: logical-call token and lending scoped to the outbound call; **provisional**, WT-ASYNC-NEST gates P3/P4), DEC-74 (DO init: `blockConcurrencyWhile` only around `ensureRuntime`; `OnInitAsync` as a lock-protected ready promise), DEC-75 (host contract: per-entry-kind table, 503 response, `CFW:<reason>:` DO RPC failures, shipped surface, `[ModuleInitializer]` + `runMain()`, A1–A9 rows), DEC-76 (Node `.mjs` packaging tools via `Exec`, manifest via generated C# file and `EmitCompilerGeneratedFiles`, `CFW2007` is an error), DEC-77 (hand-written `.mjs` host, no esbuild), DEC-78 (fragment exports functions of the worker name, S5 shape), DEC-79 (POC CI = `eng/ci.mjs`, `eng/test.mjs`), DEC-80 (POC scope, phase exits, definition of done, §20). **New:** TR-25, OQ-32, OQ-33, WT-ASYNC-NEST, §14.17, §20. **Amended:** §3.1–3.4, §4.1, §5.4, §6.1–6.4, §6.7 (`request.signal` **(verify)**), §7.1–7.6 (`QueueProducer<T>`, `D1Value.Null`, `FirstValueAsync<T>`/`Scalar<T>`, sealed-class `SqlCursor`, `Env` by constructor), §8, §9.1 (Node tools), §9.2 (manifest route, layout `bin/worker/dotnet/…`, fragment and config samples, compat date 2026-11-17), §9.5 (`package.json` pins `cf` 1.0.0-rc.5 and Wrangler ^4.168.0, `predeploy`), §10, §11.2, §13.6 (`samples/Todo`), §14.5 (CT runs under workerd), §14.14, §14.15, §15, §16; DEC-11/§6.10 (`ReadFromJsonAsync`), DEC-15, DEC-49. |
| v0.11 review fixes | **Review fixes:** `Entry.Route(method, path)` (sync; handler index plus async bit; −404/−405) and sync `HandleFetch` / async `HandleFetchAsync` taking `handlerIndex`; manifest `async` flags on `http`, `scheduled`, `queues` and DO `rpc` entries; §3.2–3.4 and §6.1/§6.2 Entry names aligned. **Workflow lock (DEC-73):** the run ticket is lent while parked on a `step.*` platform call and parked time is excluded from the hold timer; WT-ASYNC-NEST gains sleep-longer-than-hold, two instances in one isolate and `WhenAll` cases. Stale text fixed (§9.1 steps 2 and 4, §4.1 tools, `QueueProducer<T>`, `lock-reentry` in the 503 reason lists, raw `\|` in table cells). **P1 specified:** host files `host.mjs`/`host-entries.mjs`/`host-imports.mjs` and the `worker.template.mjs` placeholders, ≤ 64 KiB unminified cap, `start()` with `MONO_GC_PARAMS` and scheduler hooks, tools `cfw-stage`/`cfw-scan`/`cfw-config`/`cfw-report`/`cfw-stamp`/`verify-stamp`, `tested-runtimes.json`, targets `CloudflareGenerateConfig`/`CloudflarePackageWorker`/`CloudflareSizeGate`, `CFW2007` warning for build/test and error at publish, manifest folder; P1 first proof extended (`runMain()`, `[ModuleInitializer]` trimming); `eng/e2e/` port; phase exits gain ET-MIGRATE/ET-SECRETS/ET-TAIL (P2), PT-COLD-DO/PT-COLD-CHAIN (P3), ET-WF (P4); samples no longer take an unused `Env env`; `Entry` listed in `PublicAPI.Shipped.txt` as infrastructure; phase-ID notation note. |
| v0.11 implementation notes | `CFW2013` (manifest file not found), `CFW2014` (test-hook build refused for deploy), internal generator diagnostic `CFW0090` (§9.4); "hardened ports of" duplicate fixed; §20.4 rows: PT-COLD from one vantage (this Mac, AMS; ≥ 2 regions post-POC) and no deployed single-isolate co-location in WT-ASYNC-PAR (lock covered by local tests and S10 evidence); **P2 outcomes:** no generated `WorkersJsonContext` (the user declares a `JsonSerializerContext`; `JsonContextGenerator` emits parameterless extensions; `CFW0006`/`CFW2012` triggers updated, IMP-22), `bindings.kv()` takes no name, local cron through `/cdn-cgi/handler/scheduled`, `cf d1 migrations apply` remote by default and the database id for `--local`, JSON-only queue bodies, `D1Exception.StatementIndex` −1 under `cf dev`, §20.4 deferred rows (service bindings, `WithSession`, `[QueueOutput]`: all Should); **P2/P3a notes:** `CFW0004` code fix **delivered** (IMP-49; the §20.4 deferred row is removed); sync cron and queue handlers bypass the lock and linger (IMP-52); `request.signal` not delivered under `cf dev` (IMP-50); per-message queue decode isolation and `Ack()` survives an exception (IMP-51); DEC-73 factual note (lending implemented, WT-ASYNC-NEST passes under `cf dev`, still provisional until the deployed P3 leg; IMP-43); §20.4 deferred rows: DO WebSockets (US-DO-07), `DurableObject<TState>` (US-DO-09), `DeletedDurableObject` (US-DO-13), all **Should**, no deferred Must; **P3 notes:** host JS cap **≤ 96 KiB** (planned ≤ 64 KiB → actual 67.7 KiB), lending token `<isolateId>:<holderId>:<nonce>` with `AsyncLocal` passing and `x-cfw-parent` stripped at the Worker entry, `CloudflareMaxOutboundParkMs` (30000; Workflow parks uncapped; DEC-73 still provisional), §20.4 row (deployed lending not exercised: 0 of 1,200 pairs shared an isolate), `SqlCursor.Raw()` and typed reads throw for numbers ≥ 2^53 (`CAST(x AS TEXT)`), `CFW0013` delivered with a runtime guard; **P3 cold-start notes:** PT-COLD-DO measures the first CPU-bearing DO event of a single RPC and PT-COLD-CHAIN is the Worker plus one cold DO (IMP-59); §5.2 P3 measurement (DO CPU p95 304 / budget 310, chain CPU 382 / 510, DO wall 631 / 760, chain wall 632 / 960; STJ +12–20 ms, managed SQL +30–40 ms; the RPC envelope avoids STJ for primitives); **TR-26** (DO cold CPU margin about 2 %, IAD unmeasured; mitigations post-POC) linked from §20.4; **P4 notes:** DEC-73 and the §6.1 Workflow rows as built (release only when quiescent, otherwise keep and lend to own callbacks; resume at the FIFO head with no timeout; suspect/dead/recycled while parked → retryable rejection; no polling; parked time excluded and Workflow parks uncapped; WT-ASYNC-NEST asserts `parkedWithMono = 0` and the kept-lock case; DEC-73 still PROVISIONAL), `CFW0019`, `CFW0020` and the CFW0002 code fix (US-WF-07), `RunWorkflowAsync` separate arguments, `SendEventAsync` without `JsonTypeInfo` (registry), ET-WF-REPLAY evidence (`0gzi6haj`: 240 s sleep, one invocation, 244.4 s wall, 256 ms CPU, no replay), `samples/Onboarding` (needs no D1) and `cf workflows delete --force` in teardown, §20.4 rows (deployed replay not observed; deferred: instance listing Should, typed-column outputs Should, CFW0002 in helpers Could, façade Could); **P5 notes:** the 7 template short names as built with reserved-name-safe options (`cfbinding --kind`, `cfworkflow --input-record`/`--output-record`; `--kind service` is comment-only, §20.4), project and item deviations (`--namespace`, `./packages` feed, exit 105), `scan` reads the runtime from `stage-manifest.json` (the earlier script failed every clean build) and the `predeploy` stamp check is the mandatory `CFW2014` guard (IMP-69); §9.4 status: CFW0001–0017/0019/0020/0090 delivered, `CFW0018` and its rename fix delivered, no Must deferred (IMP-66); §20.4 rows for the deferred Should code fixes (US-GEN-03) and the CFW0018 argument conversions (US-GEN-06); §14.15: the runner's CI-4 is the template stage (E2E is `eng/e2e/`, CI-4b), a full local `ci.mjs` is about 8 minutes, per-stage timeouts from `eng/lib/steps.mjs`; **P5 gate rows:** TT-ITEMS uses `--kind`, `cfenv` `--namespace`, `cfw-scan` runtime from `stage-manifest.json` in DEC-76/§9.1, §20.4 rows (code fixes incl. "make DO class partial" and "add `[JsonSerializable]`" and the CFW0018 conversions: no Must affected; **`cfbinding --kind service` affects the Must story US-DX-17, partly met**), the template `deploy` script runs `verify-stamp` (kept `predeploy`; holds with `--ignore-scripts`), CFW0014 has no `[ThreadStatic]` exemption; **service binding as built (`747d813`, IMP-72):** `[ServiceBinding]`, `FetchAsync(WorkerRequest)`/`FetchAsync(url, …)` → `FetchResponse` (§7.3), fragment `bindings.worker({ worker })`, `cfbinding --kind service` generates the real property, **US-DX-17 met** (fetch only; RPC, `exportName`, `props` deferred under US-ENV-08, Should), DEC-73 inbound `x-cfw-parent` validated then stripped and the token travelling to a bound Worker, WT-SVC self-binding deviation and the §20.4 untested deployed cross-Worker call; the template `deploy` script already runs `verify-stamp` (present since `6e7250e`); **DX round (design as landing; IMP-74):** analyzer scoping by `CloudflareWorkerProject` (`CompilerVisibleProperty`; Worker-only rules versus determinism and attribute-driven rules; a per-diagnostic Scope column in §9.4; a new Info diagnostic `CFW0021` for SDK attributes without the property), queue names per environment (`CFW_QUEUE_<NAME>`, the `CFW_QUEUES` map, host `queue` matches the declared name, `CFW2015`/`CFW2016` validation, reserved `CFW_` names in `CFW0009`), template without an npm run-script post action (message "run `npm install`"; `dotnet new cfworker` finishes non-interactively within 60 s), §20.4 post-POC rows F-05, F-10, F-11/F-12; **final notes:** placeholders filled (`CFW0021` Info; `CFW2015` build and `CFW2016` config queue-override errors; CFW0006's uncovered-type error fires in class libraries, only the reflection part is Worker-only); §5.2 and §20.4 final PT-COLD-DO/CHAIN (n ≥ 30: DO CPU p95 392.5 against 310, 8 of 34 over; chain CPU p95 550.5 against 510; DO wall p95 832 against 760; chain wall 812 holds): **budgets not met, a deviation affecting US-RT-03 (Must), unchanged, TR-26**; teardown order with queues (`[10064]`, `[11005]`: detach consumer → Worker → Workflow → queue → Access → D1; DEC-63, §14.9); the stamp changes with every commit (SourceLink); §20.4 open item: one unexplained Todo 500 (`0gzrxglb`) and 403 (`0gzrul8n`); **last notes:** DO decision data (IMP-76) in §5.2 and §20.4 (minimal DO, Counter JIT, no-storage and AOT variants; storage first use ≈ 120 ms CPU at p95; AOT fixes CPU not DO wall; Counter AOT 10.79 MiB over the 10.5 MiB budget; AOT startup 38 ms; same-hour cells only), `CFW2017` and the AOT-intermediate isolation (IMP-77, `2fd0a45`; MT-AOT-SWITCH, MT-IL-GUARD), the Counter 503 incident (`0gzythsk`) closed as this SDK bug and the Todo 500/403 closed as platform-side; **cleanup:** TR-26 stale P3 sentence removed; §16.3 maps the trace IDs that are not literal test names to real test locations and lists the IDs with no test yet; **out-of-scope test rows:** §20.4 rows for the docs-site suites (DT-*) and TT-IDE (DEC-80); the DO WebSockets and `DurableObject<TState>` rows already cover UT-DO-WS, WT-DO-WS and UT-DO-STATEFUL; **§20.4 Should rows:** `PT-INTEROP-CALLS` (US-RT-05), `ST-SBOM` (US-SEC-02), `WT-JS-RPC` (US-ENV-08 RPC subset, US-DO-10), each deferred post-POC with no Must affected; **v0.11 budgets: 50 % of documented platform limits (user decision):** startup 500 ms (one gate; replaces 60/120 and 110/200), CPU per invocation 15 s (every cold-request budget), `blockConcurrencyWhile` 15 s, upload 32 MiB (replaces 6.0/9.0 and AOT 8.0/10.5 MiB; `CloudflareSizeBudgetKB` 32768), memory 64 MB (PT-MEM, PT-HEAP), cron/queue/alarm wall 7.5 min, **no wall budget for HTTP and DO RPC/HTTP** (measured, not gated); fail thresholds removed; S2 figures kept as "S2 reference (not a gate)"; US-RT-03 deviation closed (met), TR-26 downgraded to a latency note; ledger (MT-LEDGER) still enforces size discipline; owners line set; **final-gate records:** IMP-76 wall correction (the 810 was the shared `/do-first` Worker-wall series; the real chain wall is p95 811.75, `0gztygix`), §20.4 rows for deployed PT-MEM (local only, 32 MiB / 55.4 MiB, S8 mixed workload risk), the Mono managed heap, CT-HANDLES N = 300 and the WT-DEAD-RUNTIME parts not observable locally (**US-RT-06 (Must) partly met, user acceptance needed**), delivered marks for `CFW2010`, `CFW2002`, `CFW2012`, WT-NODECOMPAT, WT-STARTUP, MT-AOT-HINT, WT-DEAD-RUNTIME (local), CT-HANDLES and the memory gate (IMP-78, IMP-79; commits `ae862ea`, `e75c1ba`, `184a565`, `3e3f3de`, `88372fe`) |

## 20. Implementation plan (DEC-80)

**Notation.** Phase IDs are written "Phase P1…P6" in prose where they could be confused with the loader patch IDs P1–P6 (§6.1); in tables the two are distinguished by context (a "Phase" column versus a "Patch" table).

### 20.1 Toolchain pins

.NET SDK 11.0.100, runtime pack 11.0.0 (the tested list, `CFW2008`), workerd 1.20261123.1 (local `cf dev`), Node 26, `cf` 1.0.0-rc.5, Wrangler ^4.168.0, template compat date 2026-11-17. Spike code under `spikes/` is the reference implementation to port (S1 `patches.mjs`/`stage.mjs`, S10 `host.mjs`, S11 adapted patterns, S5 `cloudflare.dotnet.ts`).

### 20.2 Phases and exits

| Phase | Content | Exit (automated, macOS) |
| --- | --- | --- |
| **P1 Walking skeleton** | **First proof (OQ-32): a JSExport on the library `Entry` survives trimming and is reachable from the host (DEC-71; fallback: SDK-shipped source shim), `runMain()` returns after `Main` returns without ending the runtime, and the trimmer keeps the generated `[ModuleInitializer]`.** **Port `spikes/shared` (Access app and policy, service token, custom domain, deploy, verify, teardown by name) to `eng/e2e/`.** `Cloudflare.Workers.Sdk` (S3 props and targets, DEC-14; Node tools, DEC-76) packs to `artifacts/packages`; runtime core; HTTP router generator; hello `dotnet publish` → `cf dev` → curl | WT-ASYNC-SEQ and WT-ASYNC-PAR (fetch) locally; WT-QUICKSTART; MT-SDK-*; MT-LOADER-PATCH; hello deployed with Access (DEC-63) inside the §5.2 budgets (PT-COLD), then torn down |
| **P2 Data and bindings** | `Env` generator (DEC-72), D1 + mappers via pull-based columns (DEC-71), KV, Queue producer (`QueueProducer<T>`), vars and secrets, logging, cron and queue triggers, generated fragment (DEC-78), test kit (`TestHostBridge`, D1 fake on SQLite) | UT-*, GT-*, WT-D1 under `cf dev`, WT-HTTP; Orders HTTP+D1 slice under `cf dev`; a **Todo-shaped D1 Worker deployed** (with Access, torn down): ET-MIGRATE, ET-SECRETS, ET-TAIL |
| **P3 Durable Objects** | **WT-ASYNC-NEST first (DEC-73)**, then DO base (DEC-74), SQL/KV storage, RPC stubs, alarms; WebSockets (Should) | WT-ASYNC-NEST, WT-DO, GT-DO, UT-DO-*, ET-DO-LIFECYCLE (deployed, torn down); **PT-COLD-DO and PT-COLD-CHAIN on a deployed Counter** |
| **P4 Workflows** | Steps, retries, sleep, events, client, determinism analyzers CFW0002/CFW0005 | WT-WF, WT-WF-EVENT, UT-WF-STEP, AT-CFW0002/0005, WT-ASYNC-NEST (Workflow cases); **ET-WF deployed** |
| **P5 Tooling** | Templates pack (project and item templates), `.vscode` assets, core analyzers | TT-PROJECT, TT-ITEMS, TT-VSCODE, TT-AOT, AT-* |
| **P6 Samples** | **`samples/Todo`**: a CRUD "todo" HTTP API on D1 that logs every operation with structured logging; the **model sample for future examples** (README with run, test and deploy; migrations; unit tests on the D1 fake; a `cf dev` integration test); a DX feedback record `docs/dx-feedback/todo.md`; Orders under `cf dev` | Todo and Orders run under `cf dev`; hello and Todo deployed with Access and torn down |

### 20.3 Definition of done (POC)

The **Musts of P1–P5 pass their automated tests on macOS**; **Todo and Orders run under `cf dev`**; **hello and Todo are deployed to the test account with Access and torn down** (teardown verified by name, DEC-63). DocFX site generation, the MEL adapter, the VSIX and every post-POC item are out of POC scope.

### 20.4 Deviations: Must stories only partly met in the POC (stated honestly)

| Story | What the POC delivers | What is post-POC |
| --- | --- | --- |
| US-DOC-04 Advanced API reference | XML docs with `CS1591` as an error in shipped packages; diagnostics pages as Markdown | The DocFX-generated reference site (DT-API-COVERAGE) |
| US-DOC-01, US-DOC-02 | Quick start and tutorials as Markdown with compiled snippets and an executed Quick start (WT-QUICKSTART) | The published docs site; usability sessions (≥ 5 participants) |
| US-DOC-06 | Snippets compiled from sample projects; the gallery as a Markdown page in the repo | The gallery on the docs site; DT-A11Y |
| US-DEP-04 CI/CD pipeline | GitHub Actions and Azure Pipelines YAML as documented samples, with the command sequence executed locally (ET-CI) | Running those pipelines in hosted CI |
| PT-COLD measurement vantage | PT-COLD, PT-COLD-DO and PT-COLD-CHAIN are measured from **one vantage (this Mac, AMS)** in the POC | The **≥ 2 regions requirement** (IAD, the binding region for CPU, in particular) is post-POC; **TR-26** is a latency note: the CPU budget is 15 s and even 5× IAD (about 3.2 s) is far inside it |
| Deployed WT-ASYNC-PAR co-location | The deployed WT-ASYNC-PAR run showed **no single-isolate co-location**, so it did not exercise the lock deployed; the lock is covered by the local tests and by the S10 evidence | Deployed proof of overlap needs a forced-co-location harness (S10-style) |
| Typed RPC over service bindings, and the extra options (`exportName`, `props`, `dev`) | **Deferred.** The **minimal service binding is delivered, fetch only** (`[ServiceBinding]`, `FetchAsync`; IMP-72); typed RPC to .NET Workers via a generated interface and a dynamic call API to JS Workers are not | **US-ENV-08, Should** (no Must affected) |
| Deployed cross-Worker service call and a second .NET Worker (WT-SVC) | **Untested** (no deploy was asked for; a binding to a JS Worker is also untested). Under `cf dev` WT-SVC uses a **self-binding**, because `cf dev` runs one Worker per project | **US-ENV-08, Should**; post-POC (no Must affected) |
| D1 `WithSession` and `GetBookmark()` | Deferred in P2 | **US-D1-06, Should** (no Must affected) |
| `[QueueOutput]` on a return POCO | Deferred in P2 | **US-TRG-03, Should** (no Must affected) |
| DO WebSockets and the hibernation API | Deferred in P3a (IMP-48) | **US-DO-07, Should** (no Must affected) |
| `DurableObject<TState>` | Deferred in P3a | **US-DO-09, Should** (no Must affected) |
| `[assembly: DeletedDurableObject]` | Deferred in P3a | **US-DO-13, Should** (no Must affected) |
| Deployed lending (DEC-73) | **Not exercised deployed:** **0 of 1,200 deployed Worker/DO pairs shared an isolate**, so the lending path and the WT-ASYNC-NEST 503 `lock-reentry` item are covered **only under `cf dev` and by unit tests**; DEC-73 stays provisional | A deployed proof needs a forced-co-location harness |
| Deployed Workflow replay (DEC-73, US-WF-02/04) | **Not observed:** the deployed engine kept one invocation open across the 240 s sleep, and **`cf dev` fails an aborted run with a retryable error instead of replaying it**, so replay is covered **only by the simulator `EvictAsync` test**. Post-POC: force a replay (a longer sleep or a platform-driven eviction) | A deployed replay proof |
| Workflow instance listing (`WorkflowBinding` list) | Deferred in P4 (bindings expose no list) | **US-WF-09, Should** (no Must affected) |
| Typed-column Workflow step outputs above 8 KB (DEC-13) | Deferred in P4 (a larger result is a JSON string like any other) | **Should** (S9 refinement; no Must affected) |
| `CFW0002` inside helper methods that `RunAsync` calls | Deferred in P4 (CFW0002 checks `RunAsync` only) | **Could** (no Must affected; US-WF-07 itself is delivered) |
| Durable Functions façade (`CallActivityAsync`, `CreateTimer`, `WaitForExternalEvent`) | Deferred in P4 | **US-WF-08, Could** (no Must affected) |
| Code fixes for CFW0001 ("Add `[HttpRoute]`"), CFW0003 ("Make partial": **"make DO class partial"**, named in US-GEN-03), CFW0006 ("Add `[JsonSerializable]`", named in US-GEN-03), CFW0007 ("Convert to `await`"), CFW0009 (rename), CFW0015 ("Convert to `[Secret]`"), CFW0017 ("Change to `long …Cents`") | The **diagnostics are delivered**; the **code fixes are deferred** in P5 (IMP-66; `docs/dev/analyzers-status.md`) | **US-GEN-03, Should; no Must affected** (US-GEN-03 lists explicitly "making DO class `partial`" and "adding `[JsonSerializable]`", both deferred; the diagnostics themselves are Must stories US-GEN-02 / US-WF-07 and are delivered) |
| CFW0018 argument conversions (`[HttpTrigger]` → stacked `[HttpRoute]`, 6-field `[TimerTrigger]` cron) | The analyzer and the **rename fix are delivered**; the argument conversions are deferred | **US-GEN-06, Should** (no Must affected) |
| `cfbinding --kind service` | **Delivered (IMP-72, `747d813`):** the item now generates a real `[ServiceBinding]` property (it was comment-only in P5) | **US-DX-17 (Must): met** (fetch only; RPC, `exportName` and `props` deferred, Should, US-ENV-08) |
| Attribute-based local D1 id (F-05, `docs/dx-feedback/todo.md`) | **Post-POC:** `[D1Database("todo-db")]` generates `bindings.d1({ name })` without an id and `cf d1 migrations apply` takes only an id, so local migration needs the pinned id in `cloudflare.config.ts`; documented in the template README ("Local D1"); the attribute-based fix stays post-POC | **US-D1-04 (Must, migrations) is met** through the documented pinned-id route; the attribute-based id would be an enhancement (US-ENV-03/04 Must are met); no new story yet |
| API reference and user documentation (F-10) | **Post-POC:** XML docs with `CS1591` and the diagnostics pages exist; no user documentation for routes, query strings, D1, logging, the test kit and problem+json | **US-DOC-04 (Must) partly met** (§20.4 above); US-DOC-03 (Should) intermediate guides |
| problem+json and validation helpers, query and body binding (F-11) and `WriteAsJson` content type for problem+json (F-12) | **Post-POC:** a public `Problem`/validation helper, `[FromQuery]`/body parameter binding and a content-type override on `WriteAsJson` | **No story exists** (a new **Should** story is proposed under US-HTTP-03/04/05); US-HTTP-03 and US-HTTP-04 (Must) acceptance criteria are met, so no Must is affected |
| **PT-COLD-DO / PT-COLD-CHAIN final results (n ≥ 30)** | **Met against the 50 % budgets (DEC-37):** the worst measured CPU is 636 ms (chain) against **15 s**, and even 5× for IAD is about 3.2 s; wall is not gated. Against the **S2 reference (not a gate)** DO CPU p50 209 / **p95 392.5** / max 497 vs 310 (8 of 34 runs over); DO wall p95 832 vs 760; chain CPU p50 337 / **p95 550.5** / max 636 vs 510 (3 of 36 over); chain wall p95 812 vs 960. AMS, one vantage; **IAD unmeasured** (note). Decision data (IMP-76): minimal DO 213 / 655; Counter JIT DO 392.8 / 810; Counter JIT chain 484.5 CPU / **811.75** wall (PT-COLD-CHAIN, `0gztygix`; the earlier 810 was the shared `/do-first` Worker-wall series, IMP-76 correction); no storage in the first event 271 / 640 (shared Worker-wall series); Counter AOT DO 297.8 / 846; AOT chain 406.7 / 855; first use of storage ≈ 120 ms CPU at p95; AOT upload 10.79 MiB (inside 32 MiB); AOT startup 38 ms; same-hour cells only are comparable (§5.2) | **US-RT-03 (Must): met** (the former deviation is closed by the 50 % budget rule; TR-26 is a latency note) |
| Deployed incidents: Counter all-503 (`0gzythsk`) and the Todo 500 and 403 (`0gzrxglb`, `0gzrul8n`) | **Closed.** The Counter baseline `0gzythsk` (32 × HTTP 503, error 1102 `exceededMemory`) was **this SDK's bug**: a JIT publish after an AOT publish of the same project reused IL-stripped intermediates, so the Worker could not start; **fixed in `2fd0a45`** (IMP-77: the mode isolates the publish intermediates, `CFW2017` guards the bundle, MT-AOT-SWITCH, MT-IL-GUARD). The Todo one-off **500** (`PUT`/complete) and **403** (`DELETE`) were **platform-side**: the Worker's logs for those runs hold only `ok` invocations (statuses 404, 204, 200, 201, 400; no 500, no error event, no exception), so the answers never reached the Worker; the edge also answered 522 and 1104 while a new custom domain propagated. The harness now captures the failure identity | No open item; no Must affected |
| Docs-site test suites `DT-API-COVERAGE`, `DT-DIAG-PAGES`, `DT-LINKS`, `DT-SNIPPETS`, `DT-QUICKSTART` (§14.10) | **No DocFX site in the POC (DEC-80):** these suites need the generated site and snippet extraction, so they do not exist yet. Their stories are met in part by other tests: US-GEN-02 by AT-CFW* (and the diagnostics-page and `helpLinkUri` meta-test in `CoreAnalyzerTests.cs`), US-DEP-01/US-DOC-01 by WT-QUICKSTART and ET-QUICKSTART | **Partly met:** US-DOC-04, US-DOC-06 (Must; rows above), US-DOC-01 and US-DOC-02 (Must; row above); US-DOC-03, 05 and 07 (Should). Out of POC scope per DEC-80 (the DocFX site is post-POC) |
| `TT-IDE` (manual per-release IDE checklist) | **Out of POC scope per DEC-80:** the VS Code part is covered by TT-VSCODE (`tests/Templates.Tests/project.test.mjs`) and the S3 flow observed by the user; the Rider list is unverified and the Visual Studio/VSIX work is post-POC (03) | **US-DX-09 (Must) met** through TT-VSCODE (the IDE checklist itself is not run); **US-DX-18 (Could) partly met** (Rider unverified) |
| `PT-INTEROP-CALLS` (interop crossings per request) | **Deferred, post-POC:** no benchmark counts the JS↔.NET crossings of the reference sample (the budget of §6.3 is not gated) | **US-RT-05, Should**; no Must affected |
| `ST-SBOM` (CycloneDX SBOM per release) | **Deferred, post-POC:** no SBOM is generated or checked in the local POC CI (DEC-79) | **US-SEC-02, Should**; no Must affected |
| `WT-JS-RPC` (a JS Worker calls a .NET DO, and the RPC subset of service bindings) | **Deferred, post-POC:** no JS ↔ .NET RPC test exists; typed RPC over service bindings is deferred (row above) | **US-ENV-08 (RPC subset) and US-DO-10, Should**; no Must affected |
| Deployed PT-MEM | **Planned → actual:** a deployed memory measurement was planned; **Workers Logs carry no memory figure** (and a test-hooks build must not be deployed), so **memory is measured locally only** (linear wasm memory under `cf dev`; IMP-79). PT-HEAP: hello, Orders class and DO 32 MiB each; PT-MEM: hello (100 concurrent, 10,000 requests) 32 MiB, a 1 MiB workflow step output 55.4 MiB; all **under the 64 MiB gate**, which is its own CI-3 step. **S8's mixed workload (79.8 MiB at about 20 MB live under 1 MiB step churn) is not reproduced by the POC samples, so the 64 MB budget still carries risk for heavy-churn workloads** | **US-RT-06 (Must) is partly met** (memory gate delivered locally; not measured deployed): needs the user's acceptance (DEC-80 lists post-POC items, not this one) |
| Mono managed heap | **Not measured separately** from linear memory (only linear memory is readable from JS) | **US-RT-06 (Must), partly met**, with the row above: needs the user's acceptance |
| CT-HANDLES loop size | **Planned → actual:** the spec's 100 k-request loop became **N = 300 per kind** (CI time); flat handle counts, no growth | **US-RT-06 (Must), partly met** (a shorter loop): needs the user's acceptance |
| WT-DEAD-RUNTIME parts not observable locally | **Isolate replacement, `ctx.abort()` not recovering a DO and the Workflow dead-runtime case** are not observable under `cf dev` (workerd shares one isolate and does not enforce 128 MiB; the Workflow case is untested per DEC-68); the poisoned Worker, DO, suspect and failed-start paths are tested | **US-RT-06 (Must), partly met** (DEC-68 recovery only partly observable locally): needs the user's acceptance |
| ET-* suites not named in a phase exit (for example ET-DEPLOY of Orders, ET-QUICKSTART beyond the P1 hello run) | Run on demand with `eng/e2e/` (ported from `spikes/shared`), not as gates | Scheduled and nightly E2E |
| Windows and Linux legs of US-DOC-01, US-SDK-07 and the matrix | macOS only (Linux where cheap) | Windows, Linux matrix, nightly legs (§14.17) |

---

*End of document.*
