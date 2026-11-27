# Requirements — Cloudflare Workers for .NET (User Stories)

| | |
| --- | --- |
| **Status** | Draft v0.11 |
| **Date** | 2026-11-26 |
| **Owners** | Adrian Hall <ahall@cloudflare.com> with AI assistance |
| **Related docs** | [00-project-brief.md](00-project-brief.md) · [02-specification.md](02-specification.md) |

**MoSCoW**: **Must** = required for the first public (1.0) release; **Should** = important, 1.0 if feasible, else 1.x; **Could** = desirable, only if cheap; **Won't** = explicitly out of scope for this release.

This is a **proof of concept (POC)**: packages ship to a local folder NuGet feed, the POC developer experience is **VS Code + the `dotnet new` CLI on macOS**, the licence is MIT. **All Visual Studio / VSIX work is post-POC and lives in [03-vs-spec.md](03-vs-spec.md)** (stories moved with their IDs; see "Moved to 03" below). Requirements about public feeds, Marketplace publishing, prefix reservation, public signing and support policy are marked **post-POC**; they are kept, not deleted.

IDs are stable. `US-<EPIC>-<NN>`. Spec section numbers in 02 reference these IDs; the traceability table (02 §16) maps each to a spec section and a test.

## Personas

| ID | Persona | Summary |
| ---- | --------- | --------- |
| **Priya** | Azure Functions developer | Knows Azure Functions' method attributes, triggers, `Program.cs` and Durable Functions. Wants a familiar shape with Cloudflare names and semantics; ports guided by the mapping table (02 §8) and the porting analyzer (US-GEN-06). |
| **Sam** | .NET dev, new to Cloudflare | Lives in VS Code (POC; Visual Studio is the post-POC follow-up in 03). No JavaScript. Wants templates, one-line `dotnet new` commands and clear errors. |
| **Jo** | Cloudflare/JS developer | Has existing Workers. Wants .NET for specific services; cares about interop and control of config. |
| **Dana** | Platform/DevOps engineer | Owns CI/CD, tokens, budgets, supply-chain controls. |
| **Mo** | Maintainer | Owns the packages. Needs a clear architecture, tests, and a dependency discipline. |

## Epics

| Code | Epic |
| ------ | ------ |
| DX | Developer experience and IDE tooling |
| SDK | Build SDK, packaging and size |
| HTTP | HTTP handlers, routing, outbound fetch |
| TRG | Other triggers (cron, queue) |
| ENV | Bindings, configuration, DI, logging |
| D1 | D1 database access |
| DO | Durable Objects |
| WF | Workflows |
| RT | Runtime, interop, startup |
| GEN | Generators and analyzers |
| DEP | Deploy with `cf` |
| TST | Testing |
| DOC | Documentation |
| SEC | Security and privacy |

---

## DX — Developer experience and IDE tooling

The POC developer experience is **VS Code + the `dotnet new` CLI on macOS** (02 DEC-55). The user's original *File → New Project* and *Add →* requirement is delivered by the Visual Studio extension in [03-vs-spec.md](03-vs-spec.md); the CLI equivalents below are POC Musts.

### US-DX-02 — `dotnet new cfworker` (new project) · **Must**

As **Sam/Jo**, I want a CLI template so that I can scaffold from a terminal, CI or any editor.

- `dotnet new install` of the templates package from the local feed, then `dotnet new cfworker -n Orders`, yields a solution with a Worker project and a test project that builds with no edits.
- It contains `cloudflare.config.ts`, `cloudflare.dotnet.ts` (initial generated copy), `package.json` (with `cf` and Wrangler), `.dev.vars.example`, `Migrations/`, `.vscode/*` (US-DX-09), README.
- Template parameters: `--durable-objects`, `--workflow`, `--d1`, `--no-tests`, `--no-vscode`, `--test-framework`.
- The output builds and `dotnet test` passes on a clean macOS machine with the .NET 11 SDK; the generated README lists the prerequisites, including the `wasm-tools` workload needed for `dotnet publish`.
- *(Split from US-DX-01: the Visual Studio New Project criteria are US-DX-01 in 03.)*

### US-DX-09 — VS Code support · **Must** (promoted from Should)

As **Jo/Sam**, I want the generated project to work well in VS Code so that I do not need Visual Studio.

- The template ships `.vscode/tasks.json` with tasks to **build, test, publish, `cf dev` and `cf deploy`** (plus a local D1 migrate task).
- The template ships `.vscode/launch.json` for **attach/test debugging of desktop unit tests**: a background `test (debug)` task runs `dotnet run --project <Name>.Tests -- -waitForDebugger` (xUnit v3; `endsPattern` "Waiting for debugger to be attached") and the launch configuration attaches to the test host by `"processName": "<Name>.Tests"` (no process picker; `dotnet run` has two processes and the picker listed the parent too). Observed by the user on macOS (2026-11-26): breakpoint hit, 5/5 pass; Test Explorer lists, runs and debugs the tests, so **template test classes MUST declare a namespace**. Docs name Run → Start Debugging or the green play button as alternatives to F5 (02 §9.5; S3).
- The template ships `.vscode/extensions.json` recommending `ms-dotnettools.csharp`; the C# Dev Kit is optional. **Licence caveat:** the C# Dev Kit is under Visual Studio Community licence terms; the open-source C# extension alone is sufficient (DEC-56).
- Quick start has CLI and VS Code tabs; template tests (TT-VSCODE) assert the three files; `--no-vscode` omits them.
- *(Original US-DX-09 mixed VS Code and Rider; the Rider part is now US-DX-18. The VS F5 launch profile, US-DX-08, is in 03.)*

### US-DX-13 — `dotnet new cfworker-handler` (Add Worker handler) · **Must**

As **Sam**, I want an item template for HTTP, cron and queue handlers so that I add handlers without remembering attributes. (CLI equivalent of US-DX-03, which is in 03.)

- `dotnet new cfworker-handler -n GetOrder --trigger http|cron|queue` with `--route`, `--schedule` (5-field), `--queue`, `--namespace` generates a compiling file in `Handlers/` using `[CloudflareWorker]`, `[HttpRoute]`, `[CronTrigger]` or `[QueueConsumer]`.
- Generated code produces no analyzer warnings.
- Invalid options (e.g. a 6-field cron) are rejected with a message.

### US-DX-14 — `dotnet new cfdurableobject` (Add Durable Object) · **Must**

As **Sam**, I want an item template for Durable Objects so that stateful objects are one command away. (CLI equivalent of US-DX-04.)

- Generates a `[DurableObject] partial class` with an RPC method sample.
- Also emits `Env.<BindingName>.cs` with the `[DurableObjectBinding]` partial property (`--binding-name`), unless `--no-binding`.
- The project builds with or without the binding file.

### US-DX-15 — `dotnet new cfworkflow` (Add Workflow) · **Must**

As **Sam**, I want an item template for Workflows so that I can create a durable multi-step process. (CLI equivalent of US-DX-05.)

- Generates a `[Workflow] partial class` with typed input/output (`--input`, `--output`) and one example `step.DoAsync`.
- Emits `Env.<BindingName>.cs` with the `[WorkflowBinding]` property unless `--no-binding`.

### US-DX-16 — `dotnet new cfmigration` (Add D1 migration) · **Must**

As **Sam**, I want a numbered `.sql` file created in `Migrations/` so that schema changes follow D1 conventions. (CLI equivalent of US-DX-06; promoted to Must for the POC.)

- File name follows `NNNN_name.sql` using `--seq`.
- The file is excluded from the bundle (migrations are applied with `cf d1 migrations apply`).

### US-DX-17 — `dotnet new cfbinding` (Add binding) · **Must**

As **Sam**, I want an item template that adds a D1/KV/R2/Queue/Service/Var/Secret binding so that I do not hand-write attributes. (CLI equivalent of US-DX-07; promoted to Must for the POC.)

- `--kind`, `--name`, `--resource`, `--env-name`, `--namespace` generate `Env.<Name>.cs` (`--kind service` generates a real `[ServiceBinding]` property: fetch only, 02 §7.3; delivered), a `partial class Env` with one attributed partial property; no existing file is edited.
- A duplicate or invalid env binding name is reported by the analyzer (`CFW0009`) at build time.

### US-DX-12 — Debug .NET in workerd · **Could**

As **Mo/Priya**, I want to step through C# running in `cf dev` so that I can diagnose issues.

- Documented attach flow using the inspector and the Mono debugger proxy (a deferred investigation; ID S7 is reserved and promoted to a spike only if this story becomes Should/Must).
- Not required for the POC or 1.0; until then, documented "log-based debugging" guidance only.

### US-DX-18 — Rider via `dotnet new` · **Could**

As **Jo**, I want the templates to work in Rider so that I can use my preferred IDE. (Rider part of the former US-DX-09.)

- `dotnet new` templates are listed in the Rider New Solution dialog, or the documented command lines work.
- No Rider-specific files are shipped.

### Moved to 03-vs-spec.md (post-POC; IDs kept)

| ID | Title | Original rating | CLI counterpart kept here |
| ---- | ------- | ----------------- | --------------------------- |
| US-DX-01 | New Project in Visual Studio | Must | US-DX-02 |
| US-DX-03 | Add → Worker Handler (was "Worker Function" before v0.6) | Must | US-DX-13 |
| US-DX-04 | Add → Durable Object | Must | US-DX-14 |
| US-DX-05 | Add → Workflow | Must | US-DX-15 |
| US-DX-06 | Add → D1 Migration | Should | US-DX-16 |
| US-DX-07 | Add → Binding… | Should | US-DX-17 |
| US-DX-08 | F5 runs the Worker locally | Should | US-DX-09 (VS Code tasks) |
| US-DX-10 | Visual Studio 2022 support | Won't | — |
| US-DX-11 | "Publish to Cloudflare" profile | Could | US-DEP-01 |
| US-SDK-07-VS (new, part of US-SDK-07) | VS Test Explorer / VS debugging | — (Should in 03) | US-SDK-07 |
| US-SEC-03-VS (new, part of US-SEC-03) | VSIX telemetry | — (Must in 03) | US-SEC-03 |
| US-DOC-01-VS (new, part of US-DOC-01) | VS Quick start tab | — (Should in 03) | US-DOC-01 |

---

## SDK — Build SDK, packaging and size

### US-SDK-01 — Project SDK · **Must**

As **Sam**, I want `<Project Sdk="Cloudflare.Workers.Sdk">` so that all required settings are applied automatically.

- The SDK version is pinned in `global.json` `msbuild-sdks`; the template `global.json` also sets `"test": { "runner": "Microsoft.Testing.Platform" }`, the test project needs only `xunit.v3`, and the template ships a `.slnx` (DEC-14).
- Publishing without `browser-wasm`, with another RID, or setting `RuntimeIdentifier=browser-wasm` outside a publish is an error (`CFW3001`, `CFW3002`, `CFW3003`); `dotnet msbuild -t:Publish` needs `-p:CloudflarePublish=true`; `--no-build`/`--no-restore` across build and publish are unsupported (`NETSDK1047`).
- A minimal csproj (SDK + `TargetFramework`) builds and publishes a working Worker.
- Settings are overridable via documented `Cloudflare*` properties.

### US-SDK-02 — Publish produces a deployable Worker folder · **Must**

As **Dana**, I want `dotnet publish -c Release` to write a self-contained Worker folder so that `cf deploy` can pick it up with no manual steps.

- Output has the JS entry shim, loader, `.wasm` modules, assemblies and generated config fragment at a documented path.
- The layout is deterministic (same inputs → same bytes): `bin/worker/{worker.mjs, host.mjs, build-info.generated.mjs, dotnet/{dotnet.js, dotnet.runtime.js, dotnet.native.js, dotnet.native.wasm, boot.generated.mjs, managed/*.bin}}`.
- Packaging runs as Node `.mjs` tools shipped in the SDK package and invoked by MSBuild `Exec` targets (no C# task assembly in the POC); Node missing is error `CFW2007` at publish; the tools print `CFWxxxx` errors in MSBuild format (02 DEC-76).
- No runtime code generation is needed to start the Worker.
- The loader patch set (P1–P6, P5b + B1) is applied by the packaging step, each patch asserting its exact match count **for the tested runtime version**, followed by post-conditions; a failed assertion is build error `CFW2011` naming the patch and file (02 DEC-64). The SDK checks the runtime-pack version against a tested-version list (`CFW2008`): an untested `major.minor` is an error unless `CloudflareAllowUntestedRuntime=true`, and an untested servicing release is a warning when its counts equal the tested baseline. A CI canary runs the patch harness and a functional smoke test on every servicing release or preview.

### US-SDK-03 — Size-first defaults · **Must**

As **Dana**, I want trimming, invariant globalization and feature switches set by default so that bundles are small without expert knowledge.

- Defaults include full trimming, invariant globalization/timezone, no ICU, jiterpreter off, single thread, Mono runtime, AOT off, `MONO_GC_PARAMS=nursery-size=2m` and the default initial heap (DEC-67).
- Every default is documented with its size effect and how to override.
- A hello-world build meets the budget in 02 §5 (3.17 MB raw / 1.14 MB gzip, 3.10 MiB deployed, against the 32 MiB budget (50 % of the documented 64 MiB) and the informational 2.2 MiB Brotli target; Orders 3.62 MiB measured; size discipline is also enforced by the dependency ledger).
- `InvariantGlobalization=true` forces a native relink, so the **`wasm-tools` workload is a documented template prerequisite**; a missing workload is a build error (`CFW2003`). The prebuilt runtime is used only with ICU (`InvariantGlobalization=false`), which costs +2.3 MB raw / +0.88 MB gzip (02 DEC-48).

### US-SDK-04 — Size budget gate · **Must**

As **Dana**, I want publish to fail when a configured budget is exceeded so that regressions are caught at build time.

- `CloudflareSizeBudgetKB` (and per-asset budgets) fail the build with error `CFW2001`.
- Budgets can be set to warning or disabled explicitly.
- CI sample demonstrates a failing and a passing build.

### US-SDK-05 — Size report · **Should**

As **Mo**, I want a per-assembly size report so that I can see what a dependency costs.

- `publish` writes `size-report.json` and a console table (top N contributors, uncompressed and Brotli).
- Report diffs against a baseline file when supplied.

### US-SDK-06 — AOT as opt-in · **Should**

As **Jo**, I want `-p:CloudflareAot=true` so that I can trade size for CPU speed knowingly.

- Requires `wasm-tools` workload; clear error if missing.
- Size report shows the delta; budget gate still applies, with the same 32 MiB size budget (measured 7.17 / 9.45 MiB, Counter 10.79 MiB) and the same 500 ms startup gate (02 §5.2, DEC-37, DEC-66).
- Default stays off for the POC (confirmed by the user, 2026-11-26). `dotnet new cfworker --aot` sets `CloudflareAot=true` and the template README names it. An informational, suppressible hint (`CFW2012`, never a warning or error) tells STJ source-generation projects with AOT off that AOT may cut JSON CPU. A docs page (02 §13.5.1) gives the interpreter-versus-AOT trade-off table (measured numbers with sources, provisional values marked), when to turn AOT on or off, and a symptom → action table; `size-report.json` and the startup log state `aot`. Docs state the trade: no benefit for hello-class Workers; for Orders cold CPU p95 −9 to −18 % in IAD (AOT budgets provisional: one IAD batch) and JSON 6–19× faster; recommended for JSON-heavy or cold-start-sensitive apps.

### US-SDK-07 — Test projects can reference Worker code · **Must**

As **Sam**, I want unit tests to reference my Worker project so that I can test handlers on desktop .NET.

- Template solution builds and `dotnet test` runs without publish or RID workarounds by the user.
- Documented pattern (Spike S3 outcome) is implemented in the template.
- Debugging a unit test works in VS Code (attach to the test host via `.vscode/launch.json`). *(The VS Test Explorer part is US-SDK-07-VS in 03.)*

### US-SDK-08 — Dependency ledger enforced · **Must**

As **Mo**, I want CI to fail when a shipped package gains a dependency not in the ledger so that bundle size cannot creep silently.

- Ledger is a machine-readable file in the repo; CI compares resolved runtime dependencies with it.
- New or changed dependencies need a ledger entry with decision, size, and irreplaceable benefit.

### US-SDK-09 — `wrangler.jsonc` fallback generation · **Could**

As **Jo**, I want an optional generated `wrangler.jsonc` so that I can use Wrangler directly.

- Opt-in property; same bindings and exports as the config fragment.
- Marked unsupported for features not expressible in Wrangler config.

### US-SDK-10 — Direct emission of `cf` Build Output · **Won't (this release)**

As **Dana**, I want publish to emit the `cf` Build Output format directly so that no bundler is needed.

- Deferred: the format is not publicly documented. Re-evaluate after `cf` 1.0 GA.

---

## HTTP — HTTP handlers, routing, outbound fetch

### US-HTTP-01 — HTTP route handler · **Must**

As **Priya**, I want `[CloudflareWorker("Hello")]` with `[HttpRoute("GET", "hello/{name}")]` so that I write handlers in a shape familiar from Azure Functions, with Cloudflare names (DEC-58).

- A public method marked `[CloudflareWorker]` with one trigger parameter (`[HttpRoute]`, one or more per parameter for several methods) is discovered at compile time.
- Method may be sync or async and return `WorkerResponse`, `Task<WorkerResponse>` or a POCO.
- Missing/duplicate triggers produce analyzer errors (`CFW0001`).

### US-HTTP-02 — Route templates and parameters · **Must**

As **Priya**, I want route parameters (`{id:int}`, optional `{id?}`) bound by name so that I do not parse URLs by hand.

- Supported constraints: `int`, `long`, `guid`, `alpha`, `bool`, `minlength(n)`; documented list.
- Parameters bind to method parameters by name with type conversion.
- Ambiguous routes are a compile error (`CFW0012`).

### US-HTTP-03 — Request body access · **Must**

As **Priya**, I want `WorkerRequest.ReadFromJsonAsync<T>`, `ReadAsStringAsync`, `ReadAsBytesAsync` and form access so that I can handle common payloads.

- JSON uses source-generated contexts only; missing context is a build error (`CFW0006`).
- Max buffered body size is configurable; larger bodies fail with 413 behaviour documented.
- Headers and query are available with case-insensitive lookup.

### US-HTTP-04 — Response helpers · **Must**

As **Priya**, I want `WorkerResponse` via `CreateResponse` with `WriteAsJson`, `WriteString`, status and headers so that responses are straightforward.

- Cookies via `SetCookie` helper with attributes.
- Redirects and 404/500 helper responses available.
- Content-Type defaults documented.

### US-HTTP-05 — Return POCO / typed results · **Should**

As **Priya**, I want to return a POCO or `Results.Json(...)` so that handlers are shorter.

- POCO returned as JSON 200 using the registered context.
- Output binding properties (e.g. queue message) work on a returned POCO (see US-TRG-03).

### US-HTTP-06 — Middleware · **Should**

As **Priya**, I want `builder.UseMiddleware<T>()` and `UseWhen<T>()` on `WorkerApplicationBuilder` so that I can implement cross-cutting concerns.

- Middleware implements `IWorkerMiddleware` (`InvokeAsync(WorkerContext, WorkerDelegate next)`).
- Middleware set is resolved at compile time; no reflection.
- Order is deterministic and documented.

### US-HTTP-07 — Outbound `Fetch` client · **Must**

As **Jo**, I want a small `Fetch` API over `globalThis.fetch` so that I can call external services without `HttpClient`.

- `IFetch.FetchAsync(url, FetchOptions)` (injectable; default `Fetch`) supports method, headers, body (string/bytes/JSON), timeout/cancellation.
- Returns status, headers and body accessors.
- `HttpClient` is not referenced by the core package (see ledger).

### US-HTTP-08 — Cancellation · **Should**

As **Priya**, I want `WorkerContext.CancellationToken` bound to the request lifetime so that I stop work when the client disconnects.

- The token is **guaranteed to be cancelled when the invocation ends**. It is also cancelled when the incoming `request.signal` fires on client disconnect (compat date ≥ 2026-11-17, `enable_request_signal`) **(`request.signal` is not delivered under `cf dev`, P2 IMP-50, and never fired in S10 deployed: verify deployed)**; passed through to `Fetch` and D1 where supported.
- Cancelled operations throw `OperationCanceledException`.

### US-HTTP-09 — Streaming bodies · **Could** (deferred, post-POC)

As **Jo**, I want to stream request and response bodies so that large payloads do not need buffering.

- `Stream`-like `ReadableStream` adapter with bounded buffer.
- Memory high-water is verified in tests.
- Deferred (DEC-42); the user sees streaming as valuable later for WebSocket support.

### US-HTTP-10 — WebSocket server in a plain Worker · **Won't (this release)**

As **Jo**, I want WebSocket handling outside Durable Objects. Deferred: use hibernating WebSockets in a Durable Object (US-DO-07).

---

## TRG — Other triggers

### US-TRG-01 — Cron trigger · **Must**

As **Priya**, I want `[CronTrigger("*/5 * * * *")]` so that I can run scheduled work.

- Cloudflare 5-field expressions only; the analyzer flags Azure 6-field NCRONTAB (`CFW0004`) with a **code fix** (a zero seconds field is removed and `@daily`-style macros are rewritten to 5-field; **delivered**, 02 §9.4); locally, cron is triggered through `/cdn-cgi/handler/scheduled?cron=<expr>` under `cf dev`.
- Cron triggers appear in the generated config fragment.
- Handler receives scheduled time and cron string.

### US-TRG-02 — Queue consumer · **Must**

As **Priya**, I want `[QueueConsumer("jobs")]` with a typed batch so that I process Queue messages ("Queue consumers" is Cloudflare vocabulary).

- Parameters: `QueueBatch<T>` or single message `T`; per-message `Ack()`/`Retry(delay)`; batch `AckAll()`/`RetryAll()`.
- Unhandled exception retries the batch per Queues semantics; an explicit `Ack()` survives a later exception; a message body that cannot be decoded is logged, retried alone and excluded from the batch (the handler is skipped if none decode).
- Trigger and consumer settings appear in the config fragment; attribute defaults follow Queues (`max_batch_size` 10 (max 100), `max_batch_timeout` 5 s (max 60), `max_retries` 3 (max 100)) and out-of-range values are rejected at build time.

### US-TRG-03 — Output bindings via return type · **Should**

As **Priya**, I want a return POCO with `[QueueOutput("jobs")]` properties in a familiar output-binding shape.

- Supports queue and HTTP response combined in one return type.
- Generator emits send calls after the handler returns.

### US-TRG-04 — Email handler · **Won't (this release)**

Email Workers are deferred.

---

## ENV — Bindings, configuration, DI, logging

### US-ENV-01 — Bindings declared in C# · **Must**

As **Sam**, I want `partial class Env` with attributed partial properties so that bindings are strongly typed and discoverable.

- `[D1Database("app-db")] public partial D1Database Db { get; }` is generated; accessing it is allocation-light.
- One naming rule for all binding attributes: the env binding name defaults to the property name in UPPER_SNAKE (`Db` → `DB`) and can be set with `Name = "…"`; the positional argument is the resource name (database, namespace, bucket, queue). `[Var]`/`[Secret]` take only an optional env name.
- Env binding names must be unique and valid (`CFW0009`).
- Unused bindings are reported as info.

### US-ENV-02 — Variables and secrets · **Must**

As **Dana**, I want `[Var]` and `[Secret]` properties so that configuration is explicit and secrets never land in config.

- Vars are emitted into the config fragment; secrets only as declarations (no values).
- `.dev.vars.example` lists secret names; real `.dev.vars` is git-ignored by the template.
- Reading a missing secret throws a descriptive exception.

### US-ENV-03 — Generated config fragment · **Must**

As **Jo**, I want a generated `cloudflare.dotnet.ts` (project root, committed) so that bindings, exports and triggers stay in sync with code.

- Exports `env`, `exports`, `triggers` and `entrypoint` (derived from `CloudflareWorkerDir`) usable with `defineConfig`.
- Regenerated deterministically on every build; carries a "do not edit" header; committed, and the template ships an initial copy so `cf` commands work on a fresh clone.
- A CI build check (`CloudflareVerifyGeneratedConfig`) fails with `CFW2009` if the committed file is stale.
- Contains no secret values.

### US-ENV-04 — User-owned `cloudflare.config.ts` · **Must**

As **Jo**, I want to keep a hand-written `cloudflare.config.ts` that spreads the generated fragment so that I control routes, domains, limits and observability.

- Template's config imports and spreads the fragment.
- Docs show adding a custom domain and `limits.cpuMs`.
- Generator never overwrites the user file.

### US-ENV-05 — KV binding · **Must**

As **Sam**, I want `KvNamespace` with get/put/delete/list and metadata so that I can cache and store simple values.

- Text, bytes and JSON values; `expirationTtl`; cursor-based listing.
- Missing key returns `null`.

### US-ENV-06 — R2 binding · **Should**

As **Sam**, I want `R2Bucket` get/head/put/delete/list so that I can store objects.

- Body as bytes or string in v1; streaming per US-HTTP-09.
- Metadata and conditional options supported.

### US-ENV-07 — Queue producer · **Must**

As **Priya**, I want `QueueProducer<T>.SendAsync`/`SendBatchAsync` so that I enqueue work (the type is named `QueueProducer<T>` because `Queue<T>` collides with `System.Collections.Generic.Queue<T>` under ImplicitUsings).

- JSON via the user's source-generated `JsonSerializerContext` (JSON-only bodies in the POC); `delaySeconds` option.
- Limits are validated client-side before the call: message ≤ 128 KB (including ~100 bytes of metadata), `sendBatch` ≤ 100 messages / 256 KB, `delaySeconds` ≤ 24 h.

### US-ENV-08 — Service bindings and RPC · **Should**

As **Jo**, I want to call another Worker (JS or .NET) via a service binding so that I can compose services.

- `[ServiceBinding("auth")] ServiceBinding Auth` supports `FetchAsync` (**delivered**, P5; fragment `bindings.worker({ worker })`; 02 §7.3).
- Typed RPC to .NET Workers via generated interface; JS Workers via a thin dynamic call API (**deferred**, Should; `exportName` and `props` too).

### US-ENV-09 — Workers AI, Hyperdrive, Analytics Engine · **Could**

As **Jo**, I want these bindings so that I can use more of the platform.

- Each as an isolated optional package or partial feature, not in the core bundle.
- Documented size cost.

### US-ENV-10 — Program.cs builder and compile-time wiring · **Must**

As **Priya**, I want `WorkerApplication.CreateBuilder(args)` with `Services` registrations so that app structure is familiar from Azure Functions' `Program.cs`.

- Registered services resolved by constructor injection with source-generated wiring (no runtime DI container).
- Lifetimes: singleton and per-invocation (scoped).
- Unresolvable dependencies are compile errors (`CFW0010`).

### US-ENV-11 — Structured logging · **Must**

As **Dana**, I want `ILogger`-style logging that emits JSON to `console` so that Workers Logs and `cf observability tail` are useful.

- Levels, categories, event ids, scopes (request id, handler name as in `WorkerContext.Handler`) and exception details.
- Output format documented; one `console.*` call per entry.
- The `Microsoft.Extensions.Logging` adapter is a separate package (US-ENV-12).

### US-ENV-12 — Microsoft.Extensions.Logging adapter · **Should** (in the POC)

As **Priya**, I want a `Microsoft.Extensions.Logging` provider so that libraries and code that log through MEL `ILogger` work on Workers.

- `Cloudflare.Workers.Logging.Extensions` provides an `ILoggerProvider` modelled on MEL's `ConsoleLogger`: a JSON formatter shaped like `JsonConsoleFormatter` for Workers Logs and a simple formatter for local dev.
- Implemented over `Microsoft.Extensions.Logging.Abstractions` only; it does not reference `Microsoft.Extensions.Logging.Console` (pulls in Options/Configuration/DI).
- Not in the default bundle; its size cost is documented. Its dependency closure includes `Microsoft.Extensions.DependencyInjection.Abstractions` transitively (interfaces only), allowed inside the adapter only (DEC-51) and verified by MT-LEDGER. Rated Should (not Must) because the core logger already satisfies US-ENV-11; offered in the POC because ecosystem interop was requested (DEC-45).

---

## D1 — D1 database access

### US-D1-01 — Prepared statements with SQL · **Must**

As **Sam**, I want `Db.Prepare("SELECT … WHERE id = ?").Bind(id)` with `FirstAsync`, `AllAsync`, `RunAsync`, `RawAsync` so that I write SQL directly.

- Parameter positions and named bindings validated (max 100 parameters).
- Async results carry rows and meta.
- No ADO.NET, no EF Core.

### US-D1-02 — Source-generated row mappers · **Must**

As **Sam**, I want `AllAsync<Order>()` mapping columns to a record so that I avoid manual parsing.

- Mapper generated for `[D1Row]` types; no reflection.
- Column-to-property mapping by name with `[Column("…")]` override; missing columns diagnosed at runtime with a clear error.
- Supports nullable, `long`, `int`, `double`, `string`, `bool`, `byte[]`, `DateTimeOffset` (ISO text) and `Guid` (text); money is modelled as integer cents (`long AmountCents`); a `decimal` property is allowed only with info diagnostic `CFW0017`.

### US-D1-03 — Batch (atomic) · **Must**

As **Sam**, I want `Db.BatchAsync(stmts)` so that I execute several statements atomically in one round trip.

- Returns one result per statement.
- Any failure rolls back, mapped to `D1Exception` with statement index.

### US-D1-04 — Migrations · **Must**

As **Dana**, I want migrations in `Migrations/*.sql` applied with `cf d1 migrations apply` so that schema deployment is standard.

- Template config points `cf` at `Migrations/`.
- Docs show local and remote application; test kit applies migrations to the SQLite fake.
- Migrations are not shipped inside the Worker bundle.

### US-D1-05 — Integer precision · **Must**

As **Sam**, I want 64-bit integers handled safely so that IDs and counters do not silently lose precision.

- Values > 2^53 are transported as strings/BigInt-safe paths and round-trip correctly.
- Unsafe conversion throws rather than truncates.

### US-D1-06 — Sessions and read replication · **Should**

As **Jo**, I want `Db.WithSession(...)` and `GetBookmark()` so that I can use read replicas with sequential consistency.

- Constraint values `first-primary`, `first-unconstrained` or a bookmark.
- Bookmark can be returned in a header and reused.

### US-D1-07 — Query metadata and `ExecAsync` · **Should**

As **Dana**, I want `meta` (duration, rows read/written, served-by) and `ExecAsync` for multi-statement scripts so that I can observe and administer.

- Meta mapped to a typed record.
- `ExecAsync` documented as unsuited to production queries.

### US-D1-08 — EF Core provider · **Won't (this release)**

EF Core is explicitly excluded (size). Docs explain alternatives (SQL + row mappers).

---

## DO — Durable Objects

### US-DO-01 — Define a Durable Object · **Must**

As **Sam**, I want `[DurableObject] partial class Counter : DurableObject` so that I can write stateful logic in C#.

- Generator emits the JS class export and config entry (with SQLite storage and migration).
- The base constructor takes only `DurableObjectState`; the user class receives `Env` by primary constructor (`partial class Counter(DurableObjectState state, Env env) : DurableObject(state)`; 02 DEC-72). One-time init via `OnInitAsync` runs as a once-per-object, lock-protected "ready" promise awaited at the start of every DO event; `blockConcurrencyWhile` wraps only the JS-side runtime readiness, never a managed call (DEC-74).
- Non-partial or unsupported shapes are diagnosed (`CFW0003`).

### US-DO-02 — RPC methods · **Must**

As **Sam**, I want public async methods to be callable remotely so that stubs behave like normal interfaces.

- Public methods with serialisable parameters and return types are exposed as RPC methods.
- Return values flow back directly (unlike entity signals).
- Unsupported parameter types are diagnosed at build time.

### US-DO-03 — Typed stubs and namespaces · **Must**

As **Priya**, I want `Env.Counters.GetByName("alice")` to return a `DurableObjectStub<Counter>` with generated typed RPC methods so that calls are checked by the compiler.

- Supports `IdFromName`, `IdFromString`, `NewUniqueId`, `Get(id)`, `GetByName(name)`, location hint; `Get`/`GetByName` return `DurableObjectStub<Counter>` and the generator emits extension methods on it, one per RPC method (e.g. `await stub.IncrementAsync(1)`); there is no generated stub type.
- Stub calls are generated and trim-safe.
- Calls from tests use the in-memory harness.

### US-DO-04 — SQL storage · **Must**

As **Sam**, I want `Storage.Sql.Exec(sql, args)` with a synchronous cursor so that DOs use SQLite directly.

- `ToArray<T>()`, `One<T>()`, `Raw()`, `ColumnNames`, `RowsRead`, `RowsWritten`.
- Row mapping uses generated mappers.
- Calls are synchronous (no await), preserving DO atomicity semantics.

### US-DO-05 — Transactions · **Must**

As **Sam**, I want `Storage.TransactionSync(() => …)` so that multi-statement updates are atomic.

- Exceptions roll back and propagate.
- Async delegates are rejected at compile time (`CFW0013`).

### US-DO-06 — Alarms · **Must**

As **Priya**, I want `SetAlarmAsync`, `GetAlarmAsync`, `DeleteAlarmAsync` and `AlarmAsync(AlarmInfo)` so that I can schedule work per object.

- `AlarmInfo.RetryCount`/`IsRetry` exposed.
- Exceptions trigger the platform's retry semantics.
- Test harness can advance time and fire alarms.

### US-DO-07 — WebSocket hibernation · **Should**

As **Jo**, I want `AcceptWebSocket(ws, tags)` plus `WebSocketMessageAsync/CloseAsync/ErrorAsync` so that I can build real-time features cheaply.

- Attachment serialisation helper.
- `GetWebSockets(tag)` supported.
- Sample chat room passes an integration test.

### US-DO-08 — KV-style storage API · **Should**

As **Sam**, I want `Storage.Kv.Get/Put/Delete/List` (sync) so that I can store small values without SQL.

- JSON values via source-generated context.
- Works on SQLite-backed objects.

### US-DO-09 — Stateful Durable Object base (`DurableObject<TState>`) · **Should**

As **Priya**, I want `DurableObject<TState>`, the stateful variant of the plain `DurableObject`, so that code written against Durable Entities' `TaskEntity<TState>` ports easily.

- `DurableObject<TState>` derives from `DurableObject`; the typed value is exposed as `Data`, loaded lazily and persisted after each public call.
- Documented differences (RPC return values, no signal queue).

### US-DO-10 — Call a .NET DO from JavaScript · **Should**

As **Jo**, I want DO RPC methods callable from my JS Worker so that I can adopt .NET incrementally.

- The generated class exposes the same method names and JSON-compatible arguments.
- Sample JS Worker in repo; integration test covers it.

### US-DO-11 — `fetch` handler and `waitUntil` · **Should**

As **Jo**, I want `FetchAsync(WorkerRequest)` on a DO and `WaitUntil` so that I can serve HTTP from the object.

- Same HTTP types as handlers (`WorkerRequest`/`WorkerResponse`).
- `WaitUntil` accepts a `Task`.

### US-DO-12 — Output/input gate and concurrency doc · **Must**

As **Sam**, I want to know when requests interleave so that I write correct code.

- Docs and analyzer explain "await in DO opens input gate"; blocking waits are flagged (`CFW0007`).
- Tests prove ordering for sync SQL sequences and interleaving for awaited I/O.

### US-DO-13 — Durable Object class lifecycle (rename/delete) · **Should**

As **Sam**, I want renaming or deleting a Durable Object class to be reflected in the deployment config so that data is not lost or orphaned.

- `[DurableObject(RenamedFrom = "Old")]` emits `state: "renamed"` with `renamedTo` for the old export; `[assembly: DeletedDurableObject("Old")]` emits `state: "deleted"`; new classes are `created`.
- Generated config snapshot tests cover the three states; an E2E deploy applies created → renamed → deleted (ET-DO-LIFECYCLE).
- Generator reports an error if both a class and a deletion marker exist for the same name.

---

## WF — Workflows

### US-WF-01 — Define a Workflow · **Must**

As **Priya**, I want `[Workflow] partial class OrderWorkflow : Workflow<OrderInput, OrderResult>` so that I write durable processes in C#.

- Generator emits the exported JS `WorkflowEntrypoint` class and binding.
- `RunAsync(WorkflowEvent<OrderInput>, WorkflowStep)` receives payload, timestamp, instance id.
- Non-serialisable input types are diagnosed.

### US-WF-02 — Durable steps with retry and timeout · **Must**

As **Priya**, I want `step.DoAsync("charge", new StepConfig{…}, fn)` so that each unit of work is retried and memoised.

- `StepRetry(Limit, Delay, Backoff)` and `Timeout` map to Cloudflare config; defaults documented (5 retries, 10 s, exponential, 10 min).
- Result serialised with source-gen JSON; > 1 MiB result is a clear error.
- Name is a compile-time constant (`CFW0005`); loops use `StepName.For("charge", i)` with a deterministic value.

### US-WF-03 — Sleep · **Must**

As **Priya**, I want `SleepAsync(name, duration)` and `SleepUntilAsync(name, time)` so that I can wait without compute cost.

- Duration forms accept `TimeSpan` and the platform string forms.
- Behaviour under replay documented.

### US-WF-04 — Wait for external event · **Must**

As **Priya**, I want `WaitForEventAsync<T>(name, type, timeout)` so that approvals and callbacks work.

- Timeout throws a typed exception.
- `SendEventAsync` from the client delivers the payload.

### US-WF-05 — Typed client · **Must**

As **Sam**, I want `Env.Orders.CreateAsync(...)`, `GetAsync(id)`, `SendEventAsync` and instance `StatusAsync/PauseAsync/ResumeAsync/TerminateAsync/RestartAsync` so that I control workflows from handlers.

- Status enum covers all platform statuses.
- `CreateBatchAsync` supported.
- Typed output and error returned from status.

### US-WF-06 — Non-retryable failures · **Must**

As **Priya**, I want `NonRetryableException` so that permanent errors fail fast.

- Maps to the platform's `NonRetryableError`.
- Exception type and message cross the boundary.

### US-WF-07 — Determinism analyzers · **Must**

As **Priya**, I want build-time warnings for non-deterministic code outside steps so that I avoid replay bugs.

- Flags `DateTime.Now/UtcNow`, `Guid.NewGuid`, `Random`, I/O, `Task.Delay` in `RunAsync` outside `DoAsync` (`CFW0002`).
- Flags duplicate or non-constant step names (`CFW0005`), unawaited steps (`CFW0019`) and mutated captured variables (`CFW0020`).
- Code fix wraps in a step where possible (`CFW0002`: "Wrap in step.DoAsync"; delivered).

### US-WF-08 — Durable Functions façade · **Could**

As **Priya**, I want `CallActivityAsync`, `CreateTimer`, `WaitForExternalEvent` as thin extensions so that Durable code ports easily.

- Implemented only as extension methods over step APIs (no extra runtime).
- Differences from history replay documented and enforced by analyzers.

### US-WF-09 — Instance management and listing · **Should**

As **Dana**, I want to list and query instances and read errors so that I can operate Workflows.

- Status includes error name/message and output.
- Pagination documented; listing is a `Could` if the platform API is not exposed to bindings.

---

## RT — Runtime, interop, startup

### US-RT-01 — Workers-compatible loader · **Must**

As **Mo**, I want a custom host shim so that .NET starts in workerd without runtime code generation.

- No `WebAssembly.compile`/`instantiate(bytes)`, `eval` or `new Function` at runtime.
- `.wasm` loaded only via bundled modules.
- Verified by a scan test (`cfw-scan`, strict allow-list pinned by match count) and a workerd run.
- The loader is the stock loader plus the assertion-guarded patch set (02 DEC-03, DEC-64); the host does not supply its own `instantiateWasm`.
- **Concurrent async calls (S10, DEC-69, Settled for Worker `fetch` and Durable Objects; other entry kinds untested, OQ-31):** the host takes a per-isolate FIFO lock around every async managed call in every entry kind (DO classes included), with a holder heartbeat and orphan rule, lingers until Mono is idle, carries the scheduler fallback and a build stamp checked at deploy, and returns 503 with `X-CFW-Reason` (`lock-timeout`, `runtime-suspect`) on timeout; WT-ASYNC-PAR covers it.
- The generated `fetch` entry keeps the request context alive after the handler (`waitUntil` timer pump, 02 DEC-65) so that second and later async requests do not hang; WT-ASYNC-SEQ covers it (S2/S5 verdicts: required for `fetch`, `queue`, `scheduled` (local only); not needed for DO RPC/`fetch`/`alarm()`; Workflow only under `cf dev`).

### US-RT-02 — Disable jiterpreter and other runtime codegen · **Must**

As **Mo**, I want runtime-generated WebAssembly turned off so that the Worker is not rejected.

- SDK sets the runtime options and MSBuild properties.
- Test fails if codegen is observed.

### US-RT-03 — Lazy startup (the only POC mode) · **Must**

As **Dana**, I want the .NET runtime to start lazily on the first request so that the Worker passes deploy validation and avoids global-scope violations.

- **Lazy (first-request) initialisation is the only mode.** `CloudflareStartup=Eager` was removed (02 DEC-15): runtime init needs `setTimeout(0)`, which workerd forbids in global scope, and a promise created by a request that has ended can never settle (a promise created by another live request is fine, so concurrent first requests share the init promise; 02 DEC-15). Partial-eager was closed by S2 (instantiate is < 2 % of init).
- Local `cf workers check` timing is recorded in the size report for trends; hard startup gates use `startup_time_ms` from `cf workers versions get <id or latest> --worker <name>` or the `Worker Startup Time: N ms` line of `cf deploy` (module parse + global scope only; p95 ≤ 35 ms JIT, 71 ms AOT; gate **500 ms** for JIT and AOT, 50 % of the documented 1 s; DEC-37).
- A cold-first-request **CPU budget of 15 s** applies (50 % of the documented 30 s Paid default; hello, Orders JIT and AOT); wall time is measured and reported, **not gated** (S2 reference, not a gate: hello 520 / 600, Orders 735 / 915, AOT 665 / 835 ms), measured from platform-reported CPU/wall (Workers Logs telemetry query API) and external wall time, **never from in-Worker clocks** (PT-COLD).
- Docs state the plan implication: init is charged to the first request's CPU; every cold request measured exceeds the Free plan's 10 ms (by 3.4× to ≈ 59×), so **Paid is the baseline** and Free is not viable ([limits](https://developers.cloudflare.com/workers/platform/limits/)).
- DO instances usually get their own isolate but may share one (S2: 2 of 90; S8: 12 of 12 separate), so **per-instance state must not live in C# statics** (DEC-41). Each DO activation pays its own cold start (CPU budget 15 s; wall reported, not gated; S2 reference 310 / 760 ms, including ≈ 240 ms of platform overhead) and a Worker → DO chain with both cold has the same 15 s CPU budget (S2 reference 510 / 960 ms); measured in S2 (PT-COLD-DO, PT-COLD-CHAIN).
- The pump (DEC-65) is required for `fetch`, `queue` and `scheduled`, not for DO RPC/`fetch`/`alarm()` in the sequential case. **Overlapping async managed calls are serialised per isolate by a FIFO call lock in every entry kind, DO classes included** (DEC-69, Settled for `fetch` and DO; WT-ASYNC-PAR); lock timeouts return 503 with `X-CFW-Reason`.
- **Documented limitation (DEC-70):** async .NET work is serialised per isolate (latency ≈ K × call time, throughput ≈ 1 / call latency); scale relies on more isolates, not concurrency within one; sync calls are unaffected.

### US-RT-04 — Exception and error mapping · **Must**

As **Sam**, I want JS exceptions and rejected promises mapped to .NET exceptions (and back) so that errors are debuggable.

- Typed exceptions: `D1Exception`, `FetchException`, `DurableObjectException`, `WorkflowException`.
- Stack information preserved where available; no secrets in messages.
- Unhandled .NET exceptions return 500 and a log entry.

### US-RT-05 — Compact interop protocol · **Should**

As **Mo**, I want a small batched marshalling layer so that interop overhead stays low.

- One JS↔.NET call per operation (not per field).
- Benchmarks track calls per request for the reference sample.

### US-RT-06 — Memory configuration · **Must**

As **Dana**, I want heap settings sized for a 128 MB isolate so that Workers do not hit memory errors.

- Defaults (S8, DEC-67): `nursery-size=2m`, no soft limit, default initial heap (`CloudflareHeapInitialMB` ≤ 64), no max-heap cap; `GC.Collect()` is an app option. Documented: linear memory is 1.4–3.3× the live managed heap in 20 % steps, about 20 MB live managed data per isolate fits the Orders budget, and 128 MiB remains the budget.
- A dead .NET runtime (fatal GC abort) is detected and the isolate recycled (DEC-68); a structured 500 is returned for the failing request (WT-DEAD-RUNTIME).
- Memory high-water gate in CI.

### US-RT-07 — Memory snapshot for .NET · **Won't (this release)**

No memory snapshots from Cloudflare are available for now (DEC-43, OQ-8). Startup cost is a permanent design constraint; snapshot-based mitigations are removed. If this changes, revisit.

### US-RT-09 — Node compat off and Node-misdetection guard · **Must**

As **Dana**, I want the template and SDK to keep Node compatibility off so that the .NET loader stays on the Workers shell path.

- The template sets compat date ≥ 2026-11-17 and `compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"]` (for compat dates ≥ 2026-08-04 Node compat is on by default, so `process.versions.node` would be defined).
- Build check `CFW2010` warns (heuristic scan; cannot see computed configs) if the user's config re-enables Node compat or omits the flags with a compat date ≥ 2026-08-04; the authoritative check is a CI step that reads the cf-evaluated config from `.cloudflare/output/v1/config.json` after `cf build` and fails if Node compat is on (WT-NODECOMPAT).
- Fallback: the host masks `process` during runtime init; S1 proves the chosen approach.

### US-RT-08 — CoreCLR-on-WASM, WASI and NativeAOT-LLVM · **Won't (this release)**

Tracked as a deferred investigation (ID S6 reserved) for .NET 12; not supported in 1.0.

---

## GEN — Generators and analyzers

### US-GEN-01 — Incremental generators · **Must**

As **Mo**, I want incremental, deterministic generators so that IDE performance and builds are good.

- Generators emit dispatch, router, stubs, clients, mappers, JSON contexts, manifest.
- Output stable across machines (snapshot tested).
- No analyzer-host reflection of user assemblies.

### US-GEN-02 — Core analyzer set · **Must**

As **Sam**, I want diagnostics for common mistakes so that I find errors at compile time.

- Diagnostics `CFW0001–CFW0017` as defined in 02 §9.4, each with a docs page.
- Severity defaults documented; `.editorconfig` configurable.

### US-GEN-03 — Code fixes · **Should**

As **Sam**, I want automatic fixes for common diagnostics so that errors are quick to resolve.

- Fixes for 6-field cron conversion, making DO class `partial`, adding `[JsonSerializable]`, wrapping non-determinism in a step.

### US-GEN-04 — Trim- and AOT-safe output · **Must**

As **Dana**, I want generated code to be reflection-free so that trimming removes everything unused.

- Publish emits no trim warnings for the template app.
- A CI job publishes with `TrimmerSingleWarn=false` and fails on `IL2xxx/IL3xxx` warnings.

### US-GEN-06 — Porting analyzer from Azure Functions · **Should**

As **Priya**, I want an analyzer and code fix that rename Azure Functions names so that porting an existing app is mostly mechanical.

- `CFW0018` flags `[Function]`, `[HttpTrigger]`, `[QueueTrigger]`, `[TimerTrigger]`, `FunctionContext`, `HttpRequestData`, `HttpResponseData` and `FunctionsApplication`, even when no Azure package is referenced (syntax-only).
- The code fix renames them to `[CloudflareWorker]`, `[HttpRoute]`, `[QueueConsumer]`, `[CronTrigger]`, `WorkerContext`, `WorkerRequest`, `WorkerResponse`, `WorkerApplication` (fix-all per file/project) and converts a 6-field `[TimerTrigger]` with a `0` seconds field to a 5-field cron.
- Rated Should: cheap (name matching), makes the migration mapping (02 §8) executable; not Must because manual renaming is possible.

### US-GEN-05 — OpenAPI generation · **Could**

As **Priya**, I want an OpenAPI document generated from handlers at build time so that clients can be generated.

- Build-time only; adds nothing to the bundle.

---

## DEP — Deploy with `cf`

### US-DEP-01 — Build then `cf deploy` · **Must**

As **Sam**, I want a documented sequence `dotnet publish -c Release` → `cf deploy` so that I can ship.

- Quick start lists prerequisites (.NET 11 SDK, Node.js LTS, `npm i -g cf`, `cf auth login`) and the exact commands.
- `cf deploy` works from the template root; `cf` delegates bundling to Wrangler listed in `package.json`.
- Any `cf` syntax not verified is flagged "verify against `cf` 1.0 GA".

### US-DEP-02 — Apply D1 migrations · **Must**

As **Dana**, I want `cf d1 migrations apply` documented and wired so that schema ships with code.

- Local and remote variants shown.
- CI example gates deployment on a successful migration.

### US-DEP-03 — Secrets · **Must**

As **Dana**, I want secrets managed via `cf deploy --secrets-file` / `cf workers secrets update` so that secrets stay out of source.

- Docs show both approaches and local `.dev.vars` handling.
- Template never writes secret values to generated files.

### US-DEP-04 — CI/CD pipeline · **Must**

As **Dana**, I want ready-made GitHub Actions and Azure Pipelines samples so that deployments are automated.

- Use `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`; `cf build --mode production` then `cf deploy --prebuilt --mode production` (a mode is passed to `--prebuilt` only if the build recorded one).
- The D1 database is created once and its ID recorded in `cloudflare.config.ts`; migrations run before every deploy.
- ET-CI asserts the recorded build mode.
- Pipeline caches NuGet and npm; reports size and startup in the job summary.

### US-DEP-05 — Logs and preview · **Should**

As **Sam**, I want `cf observability tail --worker <name>` and `cf previews deploy` documented so that I can diagnose and review.

- Log format from US-ENV-11 shown in examples.
- Preview flow documented.

### US-DEP-06 — `dotnet publish -p:CloudflareDeploy=true` · **Could**

As **Sam**, I want one command to publish and deploy.

- Runs `cf deploy` after packaging; fails clearly without `cf`.

### US-DEP-07 — Pre-deploy checks · **Should**

As **Dana**, I want startup issues (error 10021) caught early so that deploys do not fail validation.

- `cf workers check` runs in CI as a local profile/trend measurement; its JSON is stored as an artifact (warnings only).
- The hard gate compares the deploy/upload-reported `startup_time_ms` with the project's `CloudflareStartupBudgetMs` (source: `cf workers versions get` or the `Worker Startup Time` line; S5, DEC-34; `cf workers check` does not report it).

---

## TST — Testing

### US-TST-01 — Desktop unit-test kit · **Must**

As **Sam**, I want `Cloudflare.Workers.Testing` so that I can test handlers on CoreCLR without Cloudflare.

- `TestEnv` with in-memory KV, R2 and Queue fakes; `FakeFetch`.
- HTTP invocation helper `TestHost.InvokeAsync(request)`.
- Package is test-only and never referenced by the Worker project.

### US-TST-02 — D1 fake on SQLite · **Must**

As **Sam**, I want a D1 fake backed by SQLite so that SQL behaves realistically.

- Applies `Migrations/*.sql`; supports batch and meta.
- `Microsoft.Data.Sqlite` is allowed here because it is test-only.
- Known behavioural differences listed in docs.

### US-TST-03 — DO harness · **Should**

As **Sam**, I want an in-memory DO harness with SQL, KV, alarms and time control so that DO logic is testable.

- Fires alarms deterministically; simulates eviction and restart.
- Runs the same generated stub extension methods.

### US-TST-04 — Workflow runner · **Should**

As **Priya**, I want a step-runner that simulates memoisation, retry, sleep and events so that I can test workflows.

- Re-executes `RunAsync` as the platform does after hibernation.
- Reports step results and non-determinism.

### US-TST-05 — workerd integration harness · **Should**

As **Dana**, I want `dotnet test` to start the published Worker in workerd so that I can test real behaviour.

- Uses `cf dev`/Miniflare; local D1, KV, DO, Workflows.
- Skipped with a clear message when Node/`cf` missing.

---

## DOC — Documentation

### US-DOC-01 — Quick start · **Must**

As **Sam**, I want a ≤ 10-minute Quick start so that I see a deployed Worker fast.

- CLI and VS Code tabs (the Visual Studio tab is US-DOC-01-VS in 03); prerequisites include the `wasm-tools` workload; ends with a deployed URL; shows an item-template command (`dotnet new cfworker-handler`).
- Executed in CI: locally in workerd on macOS (the POC machine) for every PR, and on Linux where cheap (no deploy); the deploy leg runs on label, nightly and at release.
- **Post-POC note:** Windows legs (nightly and as a release gate) are deferred; the POC is verified on macOS (02 DEC-39, DEC-55). The rating is unchanged.

### US-DOC-02 — Beginner tutorials · **Must**

As **Sam**, I want step-by-step tutorials (HTTP API, D1 CRUD, first DO, first Workflow, bindings and secrets, testing).

- Each is designed for ≤ 30 minutes; verified by a usability session (≥ 5 participants, median completion ≤ 30 min) each release; downloadable finished code.
- Snippets are compiled in CI.

### US-DOC-03 — Intermediate guides · **Should**

As **Priya**, I want how-to and concept guides so that I can solve real problems.

- Covers DO storage, WebSockets, Workflow patterns, Queues/cron, service bindings, middleware/logging, CI/CD, environments, size optimisation, Azure migration.

### US-DOC-04 — Advanced API reference · **Must**

As **Jo**, I want full API reference and MSBuild/analyzer references so that I can see everything.

- Generated from XML docs; `CS1591` error in shipped packages.
- One page per `CFW` diagnostic; property reference for `Cloudflare*` MSBuild properties.

### US-DOC-05 — Azure Functions migration guide · **Should**

As **Priya**, I want a concept-by-concept mapping so that I know what changes.

- Table with the **Azure name on the left and the new Cloudflare name on the right** for attributes, types and behaviours, with differences noted; before/after samples; mentions the porting analyzer (US-GEN-06).
- A port needs attribute, type-name and namespace changes plus body edits.

### US-DOC-06 — Snippet compilation and samples gallery · **Must**

As **Mo**, I want all docs code compiled from sample projects so that docs never rot.

- Snippets are included from real files by region markers.
- Build fails on broken or missing snippets.

### US-DOC-07 — Troubleshooting and limits · **Should**

As **Sam**, I want a troubleshooting page (10021 — startup exceeded CPU time, startup exceeded memory limit, disallowed operation in global scope —, 1102, codegen errors, size, cold start after DO wake) so that I can self-serve.

- Each error has cause, check, fix.

### US-DOC-08 — Localised documentation · **Won't (this release)**

English only for 1.0.

---

## SEC — Security and privacy

### US-SEC-01 — No secrets in generated files · **Must**

As **Dana**, I want guarantees that generated files and logs never contain secret values.

- Tests scan generated config, manifest, size report and logs.
- Secret binding values are redacted in `ToString()`.

### US-SEC-02 — Signed packages and SBOM · **Should**

As **Dana**, I want signed NuGet packages and a CycloneDX SBOM so that I can meet supply-chain policy.

- SBOM attached to each release. **Post-POC:** packages signed for public feeds (POC: local feed, unsigned).
- Reproducible builds verified in CI.

### US-SEC-03 — No telemetry by default · **Must**

As **Dana**, I want the SDK, generators and templates to send no telemetry unless I opt in. *(The VSIX part is US-SEC-03-VS in 03.)*

- No network calls during build; verified by test.
- Templates and VS Code assets contain no analytics.

---

## MoSCoW summary

| Epic | Must | Should | Could | Won't | Total |
| ------ | -----: | -------: | ------: | ------: | ------: |
| DX — Developer experience | 7 | 0 | 2 | 0 | 9 |
| SDK — Build SDK and size | 6 | 2 | 1 | 1 | 10 |
| HTTP — HTTP and fetch | 5 | 3 | 1 | 1 | 10 |
| TRG — Other triggers | 2 | 1 | 0 | 1 | 4 |
| ENV — Bindings, config, DI, logging | 8 | 3 | 1 | 0 | 12 |
| D1 — D1 database | 5 | 2 | 0 | 1 | 8 |
| DO — Durable Objects | 7 | 6 | 0 | 0 | 13 |
| WF — Workflows | 7 | 1 | 1 | 0 | 9 |
| RT — Runtime and interop | 6 | 1 | 0 | 2 | 9 |
| GEN — Generators and analyzers | 3 | 2 | 1 | 0 | 6 |
| DEP — Deploy with `cf` | 4 | 2 | 1 | 0 | 7 |
| TST — Testing | 2 | 3 | 0 | 0 | 5 |
| DOC — Documentation | 4 | 3 | 0 | 1 | 8 |
| SEC — Security and privacy | 2 | 1 | 0 | 0 | 3 |
| **Total** | **68** | **30** | **8** | **7** | **113** |

The story count exceeds the 50–80 guide because explicit Won't entries and Should/Could extensions are recorded so that scope decisions are visible. The 68 Must stories define the POC scope; a release-blocking test exists for each (02 §16).

### Changes in v0.6 (Cloudflare-named API, DEC-58)

| Item | Change |
| ------ | -------- |
| Naming map | `[Function]`→`[CloudflareWorker]`, `FunctionContext`→`WorkerContext`, `[HttpTrigger]`→`[HttpRoute("GET", "route")]`, `[QueueTrigger]`→`[QueueConsumer]`, `HttpRequestData`/`HttpResponseData`→`WorkerRequest`/`WorkerResponse`, `WorkersApplication(Builder)`→`WorkerApplication(Builder)`, `DurableEntity<TState>`→`DurableObject<TState>`; `[CronTrigger]` unchanged |
| Rewritten stories (IDs and ratings unchanged) | US-HTTP-01, 03, 04, 06, 08; US-TRG-02, 03; US-ENV-10; US-DO-09, 11; US-DX-13 (`cffunction` → `cfworker-handler`, `Functions/` → `Handlers/`); US-DX-03 title (in 03); US-DOC-05; persona Priya |
| New story | **US-GEN-06** Porting analyzer from Azure Functions (`CFW0018`) — **Should** (cheap, syntax-only; DEC-60) |

Counts: before (v0.5) 68 Must / 29 Should / 8 Could / 7 Won't = 112; after (v0.6) **68 Must / 30 Should / 8 Could / 7 Won't = 113** (GEN: 3/2/1/0 = 6).

### Changes in v0.7 (S1 results folded in; no rating or count changes)

| Story | Change |
|-------|--------|
| US-RT-03 | Retitled "Lazy startup (the only POC mode)"; `CloudflareStartup=Lazy\|Eager` removed; partial-eager moved to S2; measurement methodology (no in-Worker clocks); plan implication simplified |
| US-RT-01 | Stock loader + assertion-guarded patch set (no user `instantiateWasm`); timer pump and WT-ASYNC-SEQ |
| US-SDK-02, US-SDK-03 | Patch assertions (`CFW2011`); `wasm-tools` workload is a template prerequisite (`CFW2003`); measured hello size |
| US-RT-06, US-DOC-01, US-DX-02 | Relink is the default build; Quick start and README prerequisites list `wasm-tools` |

Counts unchanged: **68 Must / 30 Should / 8 Could / 7 Won't = 113**.

### Changes in v0.8 (S2, S3, S5, S8, S9 results folded in; no rating or count changes)

| Story | Change |
|-------|--------|
| US-RT-03 | Cold-start budgets at 50 % of the documented limits (CPU 15 s, startup 500 ms, no wall budget for HTTP and DO RPC/HTTP; the S2 figures are reference data); startup gate source; Paid baseline with the limits URL; DO isolate sharing and statics rule; pump per entry kind (DEC-65); concurrency open (TR-19) |
| US-RT-06 | S8 defaults (DEC-67); memory calibration; dead-runtime recovery (DEC-68, WT-DEAD-RUNTIME) |
| US-SDK-03, US-SDK-06 | Heap/GC defaults; AOT opt-in with its own size and startup budgets (DEC-66) |
| US-SDK-07, US-DX-09 | Candidate A Settled; CFW3001–CFW3003; `-p:CloudflarePublish=true` for `-t:Publish`; MTP runner in `global.json`, `xunit.v3` only, `.slnx`; VS Code debug recipe is a background `-waitForDebugger` task |
| US-DEP-07 | `startup_time_ms` source (`cf workers versions get`, `Worker Startup Time` line) |

Counts unchanged: **68 Must / 30 Should / 8 Could / 7 Won't = 113**.

### Changes in v0.9 (S10 folded in; no rating or count changes)

| Story | Change |
|-------|--------|
| US-RT-03 | Overlapping async calls: per-isolate call lock for all entry kinds (DEC-69, provisional); serialisation limitation and scale-by-isolates (DEC-70) |
| US-RT-01 | Host shim: lock, heartbeat, idle-aware linger and 503 `X-CFW-Reason` codes; WT-ASYNC-PAR |
| US-DX-09, US-SDK-07 | **S3 VS Code UI observed (2026-11-26):** `launch.json` attaches by `processName`; template test classes declare a namespace; F5 alternatives in docs; OQ-28 VS Code half resolved |
| US-SDK-06, US-DX-02 | **AOT decision confirmed; trade-offs documented:** `--aot` template option, `CFW2012` hint, trade-offs docs page, `aot` in the size report and startup log |

Counts unchanged: **68 Must / 30 Should / 8 Could / 7 Won't = 113**.

### Changes in v0.10 (S10 round 3 and S11 folded in; no rating or count changes)

| Story | Change |
|-------|--------|
| US-RT-01 | Loader patch (tested-version list starts at .NET 11.0.0; .NET 10 not supported): exact counts per tested runtime version, post-conditions, P5b, assertions A1–A9; tested-version list (`CFW2008`) with `CloudflareAllowUntestedRuntime`; CI canary; scheduler fallback and build stamp (DEC-64, DEC-69) |
| US-RT-03 | DEC-69 Settled for Worker `fetch` and DO (provisional wording removed); other entry kinds per OQ-31 |

Counts unchanged: **68 Must / 30 Should / 8 Could / 7 Won't = 113**.

### Changes in v0.11 (implementation-ready; no rating or count changes)

| Story | Change |
|-------|--------|
| US-DO-01 | Base constructor takes `DurableObjectState` only; `Env` by primary constructor (DEC-72); `OnInitAsync` as a lock-protected ready promise, never under `blockConcurrencyWhile` (DEC-74) |
| US-HTTP-08 | Token guaranteed at invocation end; `request.signal` firing marked (verify) (DEC-49) |
| US-ENV-07 | `Queue<T>` renamed `QueueProducer<T>` |
| US-SDK-02 | Documented `bin/worker/…` layout; Node packaging tools via `Exec`; `CFW2007` error (DEC-76) |
| US-RT-01, US-DO-02, US-WF-02 | **v0.11 review fixes:** sync/async decided before routing (`Route`, manifest `async` flags); Workflow run ticket lent while parked on `step.*` calls and parked time excluded from the hold timeout (DEC-73) |
| US-TRG-01, US-ENV-07 | **P2 implementation notes:** the `CFW0004` code fix is **delivered** under US-TRG-01; queue bodies are JSON-only |
| US-WF-07 | **P4:** the new diagnostics `CFW0019` (unawaited step) and `CFW0020` (mutated capture) and the `CFW0002` code fix are delivered (US-WF-07 is a Must) |
| US-RT-03, US-SDK-03, US-SDK-06 | **v0.11 budgets (user decision):** 50 % of the documented platform limits: startup 500 ms (one gate), CPU 15 s, upload 32 MiB, memory 64 MB; the PT-COLD-DO/CHAIN deviation against US-RT-03 is closed (met) |

Counts unchanged: **68 Must / 30 Should / 8 Could / 7 Won't = 113**. Musts only partly met in the POC (DocFX site, usability sessions, hosted CI pipelines, Windows and Linux legs) are listed in 02 §20.4.

### Fix round after v0.6 (no rating or count changes)

- Remaining uses of "function" for our handler concept replaced by "handler" (epic heading, logging scope, OpenAPI story, change tables).
- US-DOC-01: the Windows legs are moved to a post-POC note (macOS verified, Linux where cheap); other stories contain no literal Windows requirement.
- Counts unchanged: **68 Must / 30 Should / 8 Could / 7 Won't = 113**.

### Changes in v0.5 (VS/VSIX moved to 03; CLI + VS Code are the POC DX)

| Story | Before | After | Reason |
| ------- | -------- | ------- | -------- |
| US-DX-01, 03, 04, 05 | Must | **Moved to 03** (Must there) | VS-only (DEC-54) |
| US-DX-06, 07, 08 | Should | **Moved to 03** (Should there) | VS-only; CLI parts are US-DX-16/17 and US-DX-09 |
| US-DX-10 | Won't | **Moved to 03** (Won't there) | VS 2022 |
| US-DX-11 | Could | **Moved to 03** (Could there) | VS Publish profile |
| US-DX-09 | Should (VS Code + Rider) | **Must** (VS Code only) | POC IDE is VS Code (DEC-55); Rider split out |
| US-DX-13, 14, 15 | — | **Must (new)** | CLI equivalents of Add Worker handler / Durable Object / Workflow |
| US-DX-16, 17 | — | **Must (new)** | CLI equivalents of Add D1 migration / Add binding (were Should in VS) |
| US-DX-18 | — | **Could (new)** | Rider part of the former US-DX-09 |
| US-DX-02 | Must | Must (extended) | Absorbs the contents list of the VS New Project story; adds `--no-vscode` |
| US-SDK-07, US-SEC-03, US-DOC-01 | Must | Must (split) | VS parts are US-SDK-07-VS, US-SEC-03-VS, US-DOC-01-VS in 03; ratings of the 01 stories unchanged |

Counts: before (v0.4) 66 Must / 33 Should / 8 Could / 8 Won't = 115; after (v0.5) **68 Must / 29 Should / 8 Could / 7 Won't = 112**. Moved to 03: 4 Must, 3 Should, 1 Could, 1 Won't (9 stories) plus 3 split-off VS parts (03 totals: 5 Must, 5 Should, 1 Could, 1 Won't = 12).

### Changes in v0.4 (rating changes)

| Story | Before | After | Reason |
| ------- | -------- | ------- | -------- |
| US-DX-10 (VS 2022) | Should | Won't | User decision: VS 2026 only (DEC-44) |
| US-RT-07 (memory snapshots) | Could | Won't | No snapshots from Cloudflare (DEC-43) |
| US-ENV-12 (MEL adapter) | — (was an optional note in US-ENV-11) | Should (new) | Adapter offered in the POC (DEC-45); not Must because US-ENV-11 already meets logging needs |
| US-DO-13 (DO lifecycle) | — | Should (new) | Renaming/deleting DO classes needs config states (DEC-47) |
| US-RT-09 (Node compat off) | — | Must (new) | Loader would take Node paths otherwise (DEC-46) |

Counts: before 65 Must / 32 Should / 9 Could / 6 Won't = 112; after 66 / 33 / 8 / 8 = 115.

## Release scoping notes

- A Should story that slips does not block 1.0, but its Must dependencies do. Example: US-DO-09 (entity base) depends on US-DO-01/04.
- Could stories are never scheduled ahead of a Must or Should.
- Won't items are re-examined at each minor release planning; US-SDK-10 and US-RT-08 have named re-evaluation triggers (`cf` 1.0 GA; .NET 12 CoreCLR-WASM stability); US-RT-07 is revisited only if Cloudflare offers snapshots.
