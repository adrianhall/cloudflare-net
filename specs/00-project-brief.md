# Project Brief — Cloudflare Workers for .NET

| | |
| --- | --- |
| **Status** | Draft v0.11 |
| **Date** | 2026-11-26 |
| **Owners** | Adrian Hall <ahall@cloudflare.com> with AI assistance |
| **Related docs** | [01-requirements.md](01-requirements.md) (user stories, MoSCoW) · [02-specification.md](02-specification.md) (engineering spec, documentation plan, testing plan) · [03-vs-spec.md](03-vs-spec.md) (post-POC Visual Studio follow-up) |

Working name: **Cloudflare Workers for .NET**. Package prefix: `Cloudflare.Workers.*` (**not reserved**; it will eventually be owned by a Cloudflare identity, post-POC).

---

## 1. Overview

Cloudflare Workers, Durable Objects and Workflows can today be written in JavaScript/TypeScript, Python (Pyodide) and Rust (`workers-rs`). There is no supported .NET path. This project delivers one: a C# developer writes Workers, Durable Objects and Workflows in **.NET 11**, compiled to WebAssembly (Mono `browser-wasm`, the same family of runtime that powers Blazor WebAssembly), and deploys them with the new **`cf`** CLI.

The programming model is **inspired by Azure Functions (isolated worker model)** and **Durable Functions** — a familiar shape of method attributes, a context object, a `Program.cs` builder, middleware and typed bindings — but has its own **Cloudflare identity**: Cloudflare names and Cloudflare semantics, not a copy of Azure's API (spec DEC-58).

- `[CloudflareWorker("Hello")]` on a handler method, with `[HttpRoute("GET", "hello/{name}")]`, `[CronTrigger]` or `[QueueConsumer("jobs")]` on its trigger parameter; `WorkerRequest`/`WorkerResponse`/`WorkerContext` as the types. "Routes", "Cron Triggers" and "Queue consumers" are Cloudflare product vocabulary.
- A `Program.cs` builder (`WorkerApplication.CreateBuilder`).
- Orchestration concepts map onto **Cloudflare Workflows** (`step.do`, sleeps, external events) and **Durable Objects** (RPC methods, SQLite storage, alarms, WebSocket hibernation, and `DurableObject<TState>` as the stateful variant of the plain `DurableObject`). The Azure → Cloudflare mapping table is the bridge for ports (02 §8).

The developer experience for the **POC is VS Code + the `dotnet new` CLI on macOS** (Windows/Linux via the CLI where cheap): `dotnet new cfworker` creates a project, and `dotnet new cfworker-handler` / `cfdurableobject` / `cfworkflow` / `cfmigration` / `cfbinding` are the "Add Worker / Durable Object / Workflow / D1 migration / Binding" experience; the template ships `.vscode` tasks, launch and extension recommendations. The user's original requirement — **Visual Studio *File → New Project → "Cloudflare Workers"*, then *Add → Worker Handler / Durable Object / Workflow* (originally worded "Worker Function"; renamed with the API identity)** — is a **post-POC follow-up specified in [03-vs-spec.md](03-vs-spec.md)**. Bindings (D1, KV, R2, Queues, Durable Objects, Workflows, secrets, variables) are declared in C#. D1 is used with plain **SQL statements** and source-generated row mappers — **no EF Core**.

Because every kilobyte of WebAssembly costs cold-start time and memory inside a 128 MB isolate, **bundle size is a first-class design constraint**. Every dependency must justify itself in a published *dependency ledger*; anything that can be replaced by a small, tightly written custom implementation is replaced.

## 1A. POC scope

This is a **proof of concept (POC)**. Decisions (spec DEC-40):

- **Local only:** packages are built into a **local folder NuGet feed**; documentation is built locally; the IDE is **VS Code + `dotnet new` on macOS**.
- **MIT licence, no CLA.**
- **All Visual Studio / VSIX work is post-POC** and lives in [03-vs-spec.md](03-vs-spec.md) (VS 2026 only; VS 2022 is not supported). The POC has no VS 2026 and no Windows agentic environment, so spike S4 cannot run.
- **Post-POC (kept in the plan, not deleted):** Marketplace publishing, NuGet prefix reservation under a Cloudflare identity, package signing for public feeds, the support policy and the 1.0 lock (phases P7/P8 below).
- **Not available / deferred:** Cloudflare memory snapshots (startup cost is a permanent design constraint); streaming bodies (deferred, valuable later for WebSocket support).

## 2. Problem

1. **No .NET on Workers.** .NET teams (and Azure Functions teams in particular) cannot use Workers, Durable Objects or Workflows without rewriting in another language.
2. **.NET WebAssembly is not Workers-ready out of the box.** The stock `dotnet.js` loader compiles WebAssembly from bytes at runtime and the Mono jiterpreter generates WebAssembly at runtime. Workers forbid both. Default Blazor-style output is also large and slow to start compared with the 1-second global-scope startup budget.
3. **Cloudflare's model is JavaScript-shaped.** Durable Objects and Workflows must be exported *JavaScript classes*; bindings arrive on a JS `env`; configuration is `cloudflare.config.ts`. A .NET developer needs this hidden behind idiomatic C# and generated glue.
4. **Tooling gap.** No project template, no IDE integration (templates, VS Code assets, Visual Studio extension), no size feedback, no analyzers to catch Workflow determinism mistakes.

## 3. Goals

| # | Goal |
| --- | ------ |
| G1 | A C# developer can go from install to a deployed "hello" Worker in **under 10 minutes** (Quick start). |
| G2 | **Inspired by Azure Functions**: a familiar shape (method attributes, a context object, a `Program.cs` builder, middleware, typed bindings) with Cloudflare names and semantics. |
| G3 | Full support for **Workers (HTTP, cron, queue consumer)**, **Durable Objects (RPC, SQL/KV storage, alarms, WebSocket hibernation)** and **Workflows (steps, retries, sleep, events, client)**. |
| G4 | **D1 with SQL** and source-generated mappers; KV, R2, Queues, service bindings. |
| G5 | **Smallest practical bundle**: size budgets enforced in CI and at `dotnet publish`; a dependency ledger gates every package. |
| G6 | **POC: VS Code + `dotnet new` on macOS** (project template, item templates for the "Add …" experience, `.vscode` assets; Windows/Linux via CLI where cheap). **Post-POC: Visual Studio 2026** File → New Project and Add → … experience, see [03-vs-spec.md](03-vs-spec.md). |
| G7 | **Deploy with `cf`** after a build, documented end to end, including CI. |
| G8 | **Test without Cloudflare**: desktop unit-test kit (fakes, D1-on-SQLite, DO and Workflow harnesses) plus an in-workerd integration path. |
| G9 | **.NET-standard documentation**: Quick start, Beginner, Intermediate, Advanced (API reference), all code compiled in CI. |
| G10 | Trim-safe, reflection-free, AOT-compatible code throughout (generators over reflection). |

## 4. Non-goals

- ASP.NET Core / Minimal APIs / Kestrel hosting on Workers (too large; different model).
- **EF Core**, ADO.NET provider, Dapper in the runtime bundle.
- Running unmodified arbitrary NuGet packages (only trim-/WASM-safe packages are supported; the docs explain how to check).
- WASI / Component Model, NativeAOT-LLVM (not supported by .NET 11, no runtime support in Workers).
- **CoreCLR-on-WASM in v1** (deferred investigation for .NET 12; ID S6 reserved).
- Visual Studio support of any kind in the POC (post-POC, 03); Marketplace publishing (post-POC); Cloudflare memory snapshots (not available); streaming bodies (deferred).
- Multi-threading (`WasmEnableThreads`): experimental and rejected by the shell environment.
- Replicating Durable Functions' *history-replay* engine. We map to Cloudflare Workflows' name-keyed step memoization and document the difference.
- Localised documentation (post-v1).
- Email handlers, Browser Rendering, Containers in v1.
- Emitting the `cf` Build Output format directly (not publicly documented; later optimisation).

## 5. Deliverables (the pieces)

| # | Deliverable | Kind | Purpose |
| --- | ------------- | ------ | --------- |
| D1 | **`Cloudflare.Workers.Sdk`** | MSBuild project SDK (NuGet) | Layers on `Microsoft.NET.Sdk.WebAssembly`; size-first defaults; post-publish *Worker packaging* (JS shim, custom Workers loader, `.wasm` modules, config fragment); size-budget gate and report. |
| D2 | **`Cloudflare.Workers`** | Runtime library | Attributes, handler model, HTTP types, `WorkerContext`, `Env`/bindings, Fetch client, D1 API, Durable Object base class and storage, Workflow base class and step API, logging, small JS-interop layer. |
| D3 | **`Cloudflare.Workers.Generators`** and **`Cloudflare.Workers.Analyzers`** | Roslyn incremental generators and analyzers | Dispatch, router, typed DO stubs and Workflow clients, D1 row mappers, JSON contexts, manifest; diagnostics `CFW0001…` with code fixes. |
| D4 | **Bindings model** | Part of D2/D3 | Bindings declared on a partial `Env` class; generator emits `cloudflare.dotnet.ts` (project root), imported by the user-owned `cloudflare.config.ts`. |
| D5 | **`Cloudflare.Workers.Templates`** | `dotnet new` pack | Project template `cfworker`; item templates for Worker handler (`cfworker-handler`), Durable Object, Workflow, D1 migration and binding. |
| D6 | **Visual Studio extension (VSIX)** | **Post-POC — see [03-vs-spec.md](03-vs-spec.md)** | New Project entry, Add menu commands, launch/publish profiles (builds on D5 unchanged). |
| D7 | **`Cloudflare.Workers.Testing`** | Test kit (NuGet, test-only) | Fakes, SQLite-backed D1 fake, DO and Workflow harnesses, workerd integration harness. |
| D8 | **Samples** | Repo | **`samples/Todo`** (the model sample for future examples: CRUD todo API on D1 with structured logging, README, migrations, unit tests on the D1 fake, a `cf dev` integration test, and a DX feedback record), the "Orders" reference app (HTTP + D1 + Counter DO + OrderWorkflow), plus focused samples. |
| D9 | **Documentation site** | docs-as-code | Quick start, Beginner, Intermediate, Advanced; API reference; diagnostics reference. |
| D10 | **Spike results and code** | Markdown + code | P0 spikes **S1, S2, S3, S5, S8 (heap/GC sizing under 128 MB), S9 (JSON memory footprint), S10 (concurrent async invocations), S11 (loader-patch fragility across runtime versions)** calibrate budgets and confirm decisions. Results are recorded in `specs/spike-sX-result.md`; spike code lives in `spikes/SX/` and is **kept as part of the codebase**, with a shared deploy harness in `spikes/shared/` (02 DEC-62). S4 is reserved for the post-POC Visual Studio spike (03). S6 (CoreCLR-WASM) and S7 (debugging) are **not spikes**: they are deferred investigations with promotion triggers, and the IDs are reserved. |

## 6. Target users

| Persona | Needs |
| --------- | ------- |
| **Priya — Azure Functions developer** | A familiar shape (attributes, `Program.cs`, retry policies) with Cloudflare names; a migration guide with a mapping table and a porting analyzer; Durable Functions concepts mapped. |
| **Sam — .NET developer new to Cloudflare** | Template-driven start in VS Code (`dotnet new` one-liners); no JavaScript knowledge needed; clear bindings and deploy steps. Visual Studio wizards come with 03. |
| **Jo — Cloudflare/JS developer adding .NET** | Interop with existing JS Workers via RPC/service bindings; transparent output; control of `cloudflare.config.ts`. |
| **Dana — platform/DevOps engineer** | CI/CD with `cf`, API tokens, budgets and size gates, supply-chain evidence. |
| **Mo — maintainer/contributor** | Clear architecture, repo layout, test harness, dependency ledger process. |

## 7. Expectations

### 7.1 Quality bars

- All public APIs have XML docs; `CS1591` is an error in shipped packages.
- Trim-safe and AOT-analyser clean (`IsTrimmable`, `IsAotCompatible`); no runtime reflection or runtime code generation in shipped assemblies.
- Analyzers and generators run on .NET SDK 11 and are deterministic and incremental.
- Every Must requirement has an automated test; every code snippet in the docs compiles in CI.
- Semantic versioning; breaking changes only in major releases. Supported combination: .NET 11 (the tested runtime-pack list starts at 11.0.0, single-thread Mono; **.NET 10 is not a supported target**, only S11 evidence), `cf` 1.x (release candidate today; **verify against `cf` 1.0 GA**).

### 7.2 Size, performance and platform budgets (**50 % of the documented platform limits**, user decision, v0.11; **Paid plan baseline**)

| Metric | Hello-world HTTP Worker | Reference "Orders" sample (D1 + DO + Workflow) |
| -------- | ------------------------- | ----------------------------------------------- |
| Worker upload size (uncompressed, all modules) — **measured (JIT): hello 3.10 MiB, Orders 3.62 MiB; AOT (opt-in): 7.17 / 9.45 MiB; Counter AOT 10.79 MiB** | **≤ 32 MiB** (50 % of the documented 64 MiB; the dependency ledger still enforces size discipline) | **≤ 32 MiB** |
| Brotli reference size (informational; Cloudflare has no compressed limit) | ≤ 2.2 MiB | ≤ 3.2 MiB |
| `startup_time_ms` (hard gate; source: `cf workers versions get <id or latest> --worker <name>` or the `Worker Startup Time: N ms` line of `cf deploy`; under Lazy = module parse + global scope only, not .NET init; local `cf workers check` is trend-only) | **≤ 500 ms** (50 % of the documented 1 s; one gate for JIT and AOT) | same |
| **Cold first request, Lazy** — CPU per invocation (platform-reported, Workers Logs telemetry API); **no wall budget for HTTP** (reported, not gated) | **≤ 15 s** (50 % of the documented 30 s Paid default) | same (JIT and AOT) |
| **Durable Object activation** and **Worker → DO chain** — CPU | **≤ 15 s**; the DO runtime start (`blockConcurrencyWhile`) ≤ 15 s (limit 30 s); no wall budget for DO RPC/HTTP | same |
| Wall time, cron / queue consumer / DO alarm | **≤ 7.5 min** (50 % of the documented 15 min) | same |
| Memory high-water (per isolate, **linear memory**, 20 % steps; S8: 1.4–3.3× live managed heap) | **≤ 64 MB** (50 % of the documented 128 MB) | **≤ 64 MB** |
| Warm request overhead (CPU) p50 (target, not a platform limit) | ≤ 5 ms | ≤ 10 ms |

**S2 reference (not a gate):** the earlier S2-derived figures (slowest-region p95 × 1.5: hello CPU 520 / wall 600, Orders JIT 735 / 915 and AOT 665 / 835, DO activation 310 / 760, chain 510 / 960, startup 60 / 120 and 110 / 200) stay in 02 §5.2 as latency history. The worst measured cold CPU is 636 ms against the 15 s budget (even 5× for IAD is about 3.2 s).

Platform limits that drive these numbers (read 2026-11-27: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [`blockConcurrencyWhile`](https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile)): 64 MiB uncompressed Worker size, **1 s global-scope startup**, **128 MB memory per isolate including WebAssembly linear memory**, 10 ms CPU per request on Free, 30 s default on Paid.

**Plan implication (stated plainly):** workerd forbids async I/O, timers and random-value generation in global scope, and .NET runtime init needs a timer, so **Lazy (initialise on the first request, memoised per isolate) is the only POC mode**; S1 showed Eager is impossible with the stock loader. Init costs hundreds of milliseconds of CPU on the first request, which exceeds the Free plan's 10 ms, so .NET Workers require the **Workers Paid plan**: S2 measured every cold request above 10 ms, by 3.4× (hello minimum) to ≈ 59× (589 ms, Orders in IAD), against the 30 s Paid default (budget 15 s; [limits](https://developers.cloudflare.com/workers/platform/limits/)). Isolates are short-lived and not sticky, and DO instances usually, but not always, get their own isolate (S2: 2 of 90 shared), so every cold isolate — a stateless Worker, each DO activation, a hibernated DO waking — pays the start, and a Worker → DO chain can pay two. Cloudflare memory snapshots are **not available** for now, so cold start is a permanent design constraint: the answer is size, trimming and lean init. Docs and the template README say so.

**Known limitation (S10): no concurrency within an isolate.** The host serialises async .NET work per isolate (a per-isolate call lock, DEC-69); the last of K overlapping requests waits ≈ K × call time and per-isolate async throughput is ≈ 1 / call latency (≈ 18–21 req/s for a 50 ms call; Durable Object async throughput ≈ 13× lower). Sync calls are unaffected. **Scale relies on more isolates (platform fan-out, usually one DO name per isolate; DEC-41: 2 of 90 shared), not on concurrency inside one.** The lock is Settled for Worker `fetch` and Durable Objects (spec 02 DEC-69); other entry kinds are untested (OQ-31).

### 7.3 Platform support

| Area | Support |
| ------ | --------- |
| .NET | .NET 11 SDK, Mono `browser-wasm`, single-threaded; tested runtime pack 11.0.0 (.NET 10 is not a supported target) |
| Dev OS | **macOS (arm64): POC, verified.** Linux (x64/arm64) where cheap. Windows: **post-POC** (kept in the plan, not deleted). |
| IDE | **POC: VS Code with the open-source C# extension on macOS** (C# Dev Kit optional, see licence caveat in 02 DEC-56) and the `dotnet new` CLI; Windows/Linux via the CLI where cheap; Rider (Could). **Visual Studio 2026: post-POC, see [03-vs-spec.md](03-vs-spec.md).** |
| Cloudflare tooling | `cf` 1.x (Node.js LTS), Wrangler as bundler delegated by `cf`; workerd for local dev |
| Toolchain prerequisites | .NET 11 SDK, **the `wasm-tools` workload** (the default size-optimal build uses invariant globalization, which forces a native relink; S1), Node.js LTS, `cf` |
| Runtime | Node compat **off**: template sets compatibility date ≥ 2026-11-17 and flags `no_nodejs_compat`, `no_nodejs_compat_v2` (Node compat is on by default for dates ≥ 2026-08-04 and would make the .NET loader take Node paths) |

## 8. Milestones and phasing

| Phase | Name | Content | Exit |
| ------- | ------ | --------- | ------ |
| **P0** | Spikes (4–6 weeks) | **S1, S2, S3, S5, S8, S9, S10 (concurrent async invocations on one isolate) and S11 (loader-patch fragility across runtime versions), all complete**. **S1 first (≈2 weeks); then S2, S3, S5, S8, S9 in parallel (≈1–1.5 weeks each, all need S1's host shim and publish output).** S1 loader on workerd (incl. global-scope audit, Node-compat flags), S2 startup and cold start (Worker, DO activation, Worker→DO), S3 project shape and test referencing (`dotnet publish`/`dotnet msbuild -t:Publish`), S5 `cf` + Wrangler bundling, S8 heap/GC sizing under 128 MB, S9 JSON memory footprint. **S4 (Visual Studio) is reserved and lives in 03.** | "Hello" runs in workerd; budgets calibrated; go/no-go for architecture. |
| **P1** | Walking skeleton | **First: prove that a JSExport on the library `Entry` survives trimming (02 DEC-71; fallback: SDK-shipped source shim).** `Cloudflare.Workers.Sdk` (S3 props/targets plus the Node packaging tools, DEC-76) packing to `artifacts/packages`; runtime core; HTTP router generator; hello `dotnet publish` → `cf dev` → curl | WT-ASYNC-SEQ and WT-ASYNC-PAR (fetch) locally; hello deployed to the test account with Access inside the §5.2 budgets, then torn down. |
| **P2** | Data & bindings | `Env` generator, D1 + mappers (pull-based typed columns), KV, Queue producer, vars/secrets, logging, cron/queue triggers, generated fragment; test kit (`TestHostBridge`, D1 fake on SQLite) | WT-D1 under `cf dev`; Orders HTTP+D1 slice under `cf dev`. |
| **P3** | Durable Objects | **WT-ASYNC-NEST first (02 DEC-73: lock re-entry; provisional)**, then DO base, SQL/KV storage, RPC stubs, alarms; WebSockets (Should) | WT-ASYNC-NEST and WT-DO green; Counter DO sample. |
| **P4** | Workflows | Steps, retries, sleep, events, client, determinism analyzers CFW0002/0005 | WT-WF and WT-WF-EVENT green; OrderWorkflow incl. waitForEvent in workerd. |
| **P5** | Tooling | Templates pack (project + item templates), `.vscode` assets, core analyzers | TT-* and AT-* green; VS Code checklist (macOS). |
| **P6** | **Samples** | **`samples/Todo`** (model sample) with README, migrations, D1-fake unit tests, a `cf dev` integration test and `docs/dx-feedback/todo.md`; Orders under `cf dev` | **POC done =** the Musts of P1–P5 pass their automated tests on macOS; Todo and Orders run under `cf dev`; hello and Todo are deployed to the test account with Access and torn down. DocFX site, MEL adapter, VSIX and every post-POC item are out of scope; Musts therefore only partly met are listed in 02 §20.4. |
| **P7** | Hardening & docs (**post-POC**) | Intermediate/Advanced docs, API reference, diagnostics reference, migration guide, SBOM, perf gates; **post-POC:** signing for public feeds, Marketplace, prefix reservation | Public preview. |
| **P8** | GA readiness (**post-POC**) | `cf` 1.0 GA re-verification, size budget lock, support policy, 1.0 lock | 1.0. |

Later (not committed, non-blocking): deferred investigations (not spikes; IDs reserved): CoreCLR-WASM (S6, promoted if CoreCLR-WASM becomes the default or .NET 12 previews ship with it) and debugging in workerd (S7, promoted if US-DX-12 becomes Should/Must); direct Build Output emission (a documentation task at `cf` GA), streaming bodies (deferred), Durable-Functions-style façade. Memory snapshots are not available from Cloudflare; revisit only if that changes.

## 9. Key risks

| # | Risk | Likelihood / impact | Mitigation |
| --- | ------ | --------------------- | ------------ |
| R1 | Stock .NET loader/runtime uses runtime WebAssembly compilation (loader `streamingCompileWasm`, jiterpreter) which Workers forbid | High / blocking | **Mitigated by S1, measured by S11:** host shim feeds a precompiled `WebAssembly.Module` to the stock loader, whose compile step is **patched in place at packaging time** (patch set P1–P6, P5b + B1, each asserting its exact match count **per tested runtime version**, plus post-conditions; `CFW2011` on failure); jiterpreter disabled and its sites patched dead; strict `cfw-scan` gate. **Distribution model: in-place patching + a tested-version list (`CFW2008`; untested `major.minor` fails unless `CloudflareAllowUntestedRuntime=true`) + a CI canary** (patch harness and functional smoke test on every servicing release or preview). S11: a major version broke 5 of 6 patches, the one servicing pair did not (n = 1); pre-patched files are the fallback. |
| R2 | Emscripten output (`dotnet.native.js`) may use `eval`/`new Function` | Medium / blocking | S1 scans and, if needed, strips or patches at publish time. |
| R3 | Startup > 1 s or memory > 128 MB | Medium / high | Lazy init default; size policy; AOT off (opt-in, user-confirmed; trade-offs documented in 02 §13.5.1); heap sizing (S8); S2 gates. No snapshot mitigation is available; startup is a permanent constraint. |
| R4 | `cf` is a release candidate; Build Output spec undocumented; flags may change | High / medium | Delegate bundling to Wrangler through `cf`; re-verify at GA; keep `wrangler.jsonc` fallback (Could). |
| R5 | *Moved to [03-vs-spec.md](03-vs-spec.md) §8 (ID kept): VS "Add" item commands cannot come from `dotnet new` item templates alone.* | — | — |
| R6 | Test-project referencing a `browser-wasm` project is awkward | Medium / medium | S3: RID applied only at publish; library-core split in template. |
| R7 | Free plan is not supported for .NET Workers (init is charged to request CPU under Lazy, the only mode; S2: every cold request exceeds 10 ms) | High / market | Paid is the supported baseline (DEC-16); document prominently; Paid-plan note in templates; no snapshot mitigation (DEC-43). |
| R8 | Interop overhead (~10× per call) hurts D1/DO heavy paths | Medium / medium | Batched, string/bytes-based protocol; one call per operation, not per cell. |
| R9 | Workflow semantic mismatch with Durable Functions (name-keyed memoization vs history replay) | High / medium | Analyzers, explicit docs and mapping table. |
| R10 | Security/supply chain for a build-time SDK that executes during build | Low / high | SBOM, reproducible builds, no network in generators; **post-POC:** signed packages for public feeds. |
| R11 | Mono/Emscripten init uses APIs disallowed in global scope (async I/O, timers, random values) or a clock that reads 0 there; deploy fails with 10021 | Medium / high | **Retired for Lazy by S1:** init needs only `setTimeout(0)`, `Date.now`, `performance.now`; Lazy deploys with no 10021; Eager removed. |
| R12 | **Cold start is first-order, including for stateless Workers** (isolates are short-lived and not sticky); each DO activation runs its own runtime and a Worker → DO chain can pay two cold starts | High / high | Budgets for Worker, DO activation and chain (§7.2); S2 measurement; size and lean init; no snapshots available. |
| R13 | Wasm linear memory grows but never shrinks (20 % steps; 1.4–3.3× the live heap), so an isolate can exceed 128 MB; a fatal GC abort leaves the .NET runtime dead for its isolate | Medium / high | S8 defaults (`nursery-size=2m`; about 20 MB live budget; DEC-67); dead-runtime detection and forced recycle (DEC-68, TR-20); payload caps. |
| R14 | Node-compat misdetection: compat dates ≥ 2026-08-04 define `process.versions.node` and the loader takes Node paths | Medium / high | Template flags `no_nodejs_compat`/`no_nodejs_compat_v2`, compat date ≥ 2026-11-17, `process` masking fallback, build warning; proven in S1. |
| R15 | JSON CPU on the Mono interpreter (≈ 2.6 MB/s for STJ) rather than memory (S9) | Medium / medium | JS-side parsing for large payloads; `Utf8JsonReader/Writer` for internal frames; AOT opt-in (6–19×); Paid baseline (DEC-11, TR-21). |
| R16 | **Concurrent async .NET calls on one isolate fail** (K−1 of K hang; a poisoned isolate stays failing for ≥ 29 min; S5, S10) | High / high | **Mitigated; Settled for Worker `fetch` and Durable Objects (S10 round 3, DEC-69):** per-isolate FIFO call lock plus scheduler fallback, soaked on the final build (3,000 local and 3,900 deployed K = 16 bursts, 400 K = 64; 0 stuck holders). Scope and limits: `alarm`/`queue`/`scheduled`/Workflow untested (OQ-31), two unexplained earlier-build events, untested 60 s hold default, init-abort coldness; WT-ASYNC-PAR; TR-19. |
| R17 | **Async .NET work is serialised per isolate**: latency ≈ K × call time, async throughput ≈ 1 / call latency (≈ 18–21 req/s for a 50 ms call), DO async ≈ 13× lower (S10) | Medium / medium | Documented limitation (DEC-70); scale relies on isolate fan-out; short async calls and batched I/O; sync calls unaffected. |
| R18 | **Lock re-entry deadlock**: Workflow step callbacks and same-isolate Worker → DO calls run under a lock held until the managed Task completes (02 DEC-73, TR-25) | High / high | Logical-call token and lending scoped to the outbound call; **WT-ASYNC-NEST gates P3/P4**; fallback: dev-only same-isolate path and 503 `lock-reentry`. |

## 10. Success measures

- **Time to first deploy** ≤ 10 min (measured in the CI-run Quick start and by usability sessions with 5+ developers; tutorials: median ≤ 30 min).
- Hello-world and reference sample are **within budgets** (section 7.2) on every release; no size regression > 3 % without a recorded waiver.
- 100 % of **Must** stories pass acceptance tests; ≥ 90 % of Should.
- Docs: all snippets compile; Quick start validated in CI (locally in workerd on macOS for every PR, Linux where cheap; deploy leg on label, nightly and at release; **Windows legs post-POC**); ≥ 4/5 satisfaction on a doc survey for Quick start and Beginner tutorials.
- Azure migration: a sample Azure Functions HTTP app can be ported with attribute, type-name and namespace changes plus body edits, in under 30 minutes, guided by the mapping table (02 §8) and the porting analyzer (< 30 min for the guide's example).
- Adoption (**post-POC**, after public preview): template downloads, GitHub issues closed within SLA, ≥ 3 external production-like samples.

## 11. Dependencies and assumptions

- Cloudflare will keep `cf` supporting delegated bundling through Wrangler and `cloudflare.config.ts` imports (verify at GA).
- Mono browser-wasm remains supported in .NET 11 servicing.
- workerd continues to allow bundled `.wasm` modules via `import` and forbids runtime codegen (documented behaviour today).
- VS Code with the C# extension (and the `dotnet new` CLI) is sufficient for the POC; Visual Studio assumptions (Extensibility APIs, VSIX side-loading) are in 03.

## 12. Open items (carried into 02)

Resolved (see spec §17.1): POC scope and local feed, MIT licence, SDK layering (S3), DO isolate sharing (measured: rare, not guaranteed), startup source and module defaults (S5), test tooling, `cf` details, Workers runtime flags, snapshots (none), IDE = VS Code + `dotnet new` (VS post-POC, 03), MEL adapter (in the POC), JSON memory (S9) and heap sizing (S8).

Still open (spec §17.2): the Cloudflare identity that will own the `Cloudflare.Workers.*` prefix (post-POC); streaming/`ReadableStream` interop (deferred); concurrency for `alarm`, `queue`, `scheduled` and Workflow (S10 settled `fetch` and DOs only); the DO isolate-sharing rate; final package/brand naming. Visual Studio open items (Add-submenu placement, VSIX-delivered templates) are in 03.

## 13. Changes in v0.5–v0.11

Based on `9dfc6af..HEAD` (v0.5 VS extraction, v0.6 rename, and the fix round).

| Version | Change |
| --------- | -------- |
| v0.5 | All Visual Studio / VSIX work moved to [03-vs-spec.md](03-vs-spec.md); POC developer experience is VS Code + `dotnet new` on macOS; S4 removed from P0; phase P5 covers templates, VS Code assets and the test kit |
| v0.6 | API identity: Functions-inspired, Cloudflare-named (`[CloudflareWorker]`, `[HttpRoute]`, `[QueueConsumer]`, `WorkerContext`, `WorkerRequest`/`WorkerResponse`, `WorkerApplication`, `DurableObject<TState>`; item template `cfworker-handler`); goal G2 and the Azure-migration success measure reworded; porting analyzer `CFW0018` added as a Should |
| v0.6 fix round | Remaining "function" wording replaced by "handler"; P0 spike list corrected (S1, S2, S3, S5, S8, S9); **Windows legs are post-POC** (macOS verified, Linux where cheap); spike outputs rule (code in `spikes/SX/`, results in `specs/spike-sX-result.md`, shared harness in `spikes/shared/`) and the Access-on-deploy test-account rule (DEC-62, DEC-63) |
| v0.7 | S1 results folded in (02 v0.7): loader patch set as a packaging step, timer pump, Lazy-only startup, `wasm-tools` as a template prerequisite, measured sizes (hello 3.17 MB raw / 1.14 MB gzip), measurement methodology; R7/R11 updated; P0 spike S1 complete |
| v0.8 | S2, S3, S5, S8, S9 results folded in (02 v0.8): final cold budgets and startup gates (§7.2), Paid baseline with measured cold CPU, AOT opt-in (DEC-66), heap/GC defaults (DEC-67), dead-runtime recovery (DEC-68), project shape settled with CFW3001–3003, JSON paths, Build Output v1 (no `wrangler.config.ts`); R7/R13/R15 updated, R16 added; S10 added (in review) |
| v0.8 fix round | Review fixes in 02/01 (see 02 §19): ICU caveat, AOT range and provisional AOT budgets, stale text, Quick start CI consistency |
| v0.9 | S10 folded in (02 v0.9): per-isolate .NET call lock for all entry kinds (DEC-69, provisional on two conditions), serialisation cost and scale-by-isolates implication (DEC-70, §7.2 limitation, R17), R16 updated, P0 spike S10 complete; S3 VS Code UI observed 2026-11-26 (attach by `processName`); AOT decision confirmed (opt-in; trade-offs documented in 02 §13.5.1) |
| v0.10 | (incl. review fixes: tested-version list starts at 11.0.0; .NET 10 not supported) S10 round 3 and S11 folded in (02 v0.10): DEC-69 Settled for Worker `fetch` and DO (soaks closed C1/C2; scheduler fallback; no per-DO opt-out); loader patching stays in place with exact counts per tested version, a tested-version list (`CFW2008`, `CloudflareAllowUntestedRuntime`) and a CI canary (DEC-64, TR-1, R1); R16 updated; P0 spike S11 complete |
| v0.11 | Implementation-ready (02 v0.11, DEC-71…DEC-80): interop marshalling, `WorkerEnv`, lock re-entry (provisional, WT-ASYNC-NEST), DO init, host contract, Node packaging tools, host source, fragment shape, local POC CI, scope and definition of done; phases re-cut (P1–P6, post-POC P7/P8); `samples/Todo` added (D8); risk R18 |
| v0.11 review fixes | 02 v0.11 review fixes (see 02 §19): `Route` and async flags, Workflow lock lending, P1 host files and tools specified, DoD tests (E2E port to `eng/e2e/`), phases renumbered P7/P8 for post-POC |
| v0.11 budgets | Budgets are 50 % of the documented platform limits (user decision): startup 500 ms, CPU 15 s, `blockConcurrencyWhile` 15 s, upload 32 MiB, memory 64 MB, cron/queue/alarm wall 7.5 min, no wall budget for HTTP and DO RPC/HTTP; S2 figures kept as reference; owners line set (02 DEC-37, §5.2) |
