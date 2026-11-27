---
marp: true
theme: default
paginate: true
size: 16:9
style: |
  section {
    font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
    font-size: 30px;
    color: #1d1d1f;
    background: #ffffff;
    padding: 56px 72px;
  }
  h1 { color: #F38020; font-size: 1.5em; }
  h2 { color: #1d1d1f; border-bottom: 5px solid #F38020; padding-bottom: 8px; font-size: 1.25em; }
  strong { color: #c2570a; }
  a { color: #c2570a; }
  li { margin: 0.25em 0; }
  code { background: #fdf0e3; color: #1d1d1f; }
  pre code { background: #f6f6f6; font-size: 0.62em; line-height: 1.35; }
  section::after { color: #F38020; }
  section.lead { background: #1d1d1f; color: #ffffff; justify-content: center; }
  section.lead h1 { font-size: 2.1em; }
  section.lead strong { color: #F38020; }
  section.lead::after { color: #F38020; }
  table { font-size: 0.78em; }
  th { background: #F38020; color: #ffffff; }
  .small { font-size: 0.75em; }
  blockquote { border-left: 8px solid #F38020; background: #fdf0e3; margin: 0.6em 0 0; padding: 0.3em 0.8em; font-size: 0.9em; }
  blockquote p { margin: 0; }
---

<!-- _class: lead -->
<!-- _paginate: false -->

# Cloudflare Workers for .NET

Write Workers, Durable Objects and Workflows in C#, compiled to WebAssembly, deployed with `cf`.

<!--
Welcome. Short talk, about ten minutes, then a live demo.
Project status: a proof of concept (Draft v0.11 of the brief, 2026-11-26), targeting .NET 11. POC scope is local only: packages come from a local NuGet feed, the IDE is VS Code plus the dotnet CLI on macOS.
Source: specs/00-project-brief.md §1, §1A.
-->

---

## The problem

**Customers want to build Workers applications using .NET.**

- **Who:** enterprises with a stable of C# / .NET developers
- **Why:** they don't want to re-tool their teams to another language, and want to reuse the C# skills and code they have
- **Why Workers:** low latency at the edge, close to users
- **Today:** Workers supports JS/TS, Python and Rust, but **no supported .NET path**

<!--
Brief §1 and §2: "No .NET on Workers. .NET teams cannot use Workers, Durable Objects or Workflows without rewriting in another language."
The customer is the enterprise with an established base of C# developers; the cost they want to avoid is re-tooling and retraining teams, and rewriting working C# code.
Edge latency is the motivation for Workers itself; the repo does not quantify it, so do not quote a number.
-->

---

## Why .NET won't "just work" on Workers

- **Workers has no .NET runtime.** WebAssembly is required
- **The stock loader assumes a browser or Node.** A V8 isolate is neither
- **No generation for Workers bindings.** (No typed .NET `Env`)
- **No support for concurrent async requests on a single isolate.**

<!--
1. No .NET runtime: Workers are V8 isolates, not processes, so there is no CoreCLR; .NET runs as WebAssembly (Mono browser-wasm, the family behind Blazor WebAssembly; brief §1). Consequence: no runtime code generation. The stock loader compiles wasm from bytes at runtime and the Mono jiterpreter generates wasm at runtime, and Workers forbid both (brief §2 item 2). So there is no JIT and no reflection-emit: trimming and source generators replace reflection, which rules out reflection-based JSON and EF Core. D1 uses plain SQL with source-generated row mappers (brief §4, goal G10).
2. Stock loader: dotnet.js assumes a browser or Node. A publish-time loader patch set (P1–P6, plus P5b and B1) fixes it; each patch asserts its exact match count for the tested runtime version. A major .NET version broke 5 of 6 patches, so there is a tested-version list and a CI canary that runs on every servicing release.
3. Bindings: nothing generates .NET types for Workers bindings (as `cf`/wrangler type generation does for TypeScript); bindings arrive as JS objects on `env`. Our fix: the source generator emits the typed `Env` from the attributed partial class, and the `cloudflare.dotnet.ts` fragment that the user-owned `cloudflare.config.ts` imports (brief §5 D4). The generated surface also does the marshalling (the D1 mapper throws on integers beyond 2^53, DEC-27).
4. Concurrency: with K concurrent requests awaiting async C# on one isolate, exactly one succeeded and K−1 failed ("Worker's code had hung"), because the runtime is single-threaded with one event loop shared with the platform. Our fix is a per-isolate call lock: async .NET work is serialised per isolate, and scale comes from more isolates. Settled for Worker fetch and Durable Objects; 3,000 local and 3,900 deployed bursts of 16 showed 0 stuck holders (DEC-69, DEC-70).
-->

---

## What a good .NET experience needs

| Area | Description |
| --- | --- |
| **Programming model** | Idiomatic .NET: `Program.cs` builder, dependency injection, attribute-based handlers, platform lifecycle support |
| **Bindings** | Support all CF services (D1, KV, R2, Queues, DOs, Workflows) with source generation |
| **Tooling** | `dotnet new` templates; build, test, and publish with deployment via the `cf` CLI |
| **Testing** | Standard xUnit / MSTest testing with VS Code debugger support; Roslyn analyzers for Workers pitfalls |
| **Local development** | `cf dev` / Miniflare support |

<!--
Sources: brief §1 (programming model, templates), §3 goals G1–G10, §5 deliverables D1–D8, §7.2 budgets; spec §9.5 (templates and VS Code assets).
- Programming model: Program.cs builder (WorkerApplication.CreateBuilder), DI, [CloudflareWorker] with [HttpRoute]/[CronTrigger]/[QueueConsumer], Azure Functions shape with Cloudflare names (DEC-58). Platform lifecycle: Durable Objects and Workflows must be exported JS classes (brief §2 item 3); the generator emits them and the C# classes follow the platform lifecycle and replay rules. Workflows memoize steps by name (not Durable Functions history replay).
- Bindings: the source generator emits the typed Env from the attributed partial class and the cloudflare.dotnet.ts fragment imported by the user-owned cloudflare.config.ts (brief §5 D4). D1 (with source-generated row mappers), KV, R2, Queues, DO and Workflow bindings. int64 above 2^53 cannot cross JS exactly: the D1 mapper throws rather than truncate (DEC-27); use TEXT or CAST(x AS TEXT).
- Tooling: dotnet new templates (cfworker plus cfworker-handler, cfdurableobject, cfworkflow, cfmigration, cfbinding, cfenv; IMP-68). The SDK Cloudflare.Workers.Sdk sits on Microsoft.NET.Sdk.WebAssembly; dotnet build/test/publish produces a Worker folder; cf builds and deploys it. Deploy is protected by Cloudflare Access: the e2e harness creates the Access application and policy before the deploy (without them: error 1050). Budgets are 50 % of the documented platform limits, Paid plan baseline (brief §7.2, user decision v0.11): upload ≤ 32 MiB, startup_time_ms ≤ 500 ms, memory ≤ 64 MB, cold CPU ≤ 15 s; size and startup gates run at publish and deploy.
- Testing: the template offers xUnit v3 or MSTest (IMP-69, --test-framework). Cloudflare.Workers.Testing is the test kit: fakes and a SQLite-backed D1 fake, so tests run the real handlers on CoreCLR. Debugging: the test (debug) background task plus the processName attach in launch.json (spec §9.5, US-SDK-07). Roslyn analyzers CFW0001... catch Worker pitfalls (reflection JSON, blocking waits, mutable statics, workflow determinism CFW0002/0005/0019/0020).
- Local development: cf dev runs the real workerd locally with a local D1 (Miniflare simulation).
-->

---

## Constraints: what you'll run into

- **Cold start ~100 ms CPU**, so the Free plan isn't enough
- **One request's async .NET work at a time per isolate.** Concurrent requests queue; `Task.WhenAll` inside a request is fine
- **No reflection:** source generators instead; no EF Core, no reflection-based JSON
- **Integers limited to JavaScript's 2^53**
- **Memory: 40–50 MiB per isolate is normal**

<!--
1. Hello cold CPU p50 90 / p95 170 ms (worklog, final deployed verification and IMP-75 republish); the Free plan has 10 ms CPU (DEC-16). AMS, one vantage.
2. DEC-70: async work is serialised per isolate across requests, about 18–21 req/s for a 50 ms call; a waiter that times out gets 503 with X-CFW-Reason. Task.WhenAll of outbound calls inside one invocation is supported (samples/Counter/Handlers.cs).
3. IMP-22: you declare a JsonSerializerContext; [D1Row] mappers are source-generated; CFW0006 flags reflection.
4. DEC-27: the mapper throws beyond ±2^53; read large integers as text with CAST(x AS TEXT).
5. IMP-80: deployed isolate memory P50 40–43 / P999 48–50 MiB against the 128 MiB limit. Workflows with large step outputs use more: 72.4 MiB at about 1 MiB of output.
-->

---

## What is available? (1/2): Runtime

| | Available in the POC | Not yet |
|---|---|---|
| **Workers** | HTTP, cron, and queue consumers, secrets | Streaming bodies |
| **Durable Objects** | RPC and `fetch`, SQL (`SqlCursor`) and KV-style storage, alarms, typed stubs, call lock and lending | WebSockets and hibernation, typed durable objects |
| **Workflows** | `RunAsync` with durable steps, retry policy, sleep, human in the loop (wait for event with timeout), start, query and control instances | Instance listing |

<style scoped>table { font-size: 0.68em; }</style>

<!--
Sources: specs/02-specification.md §20.2 (phases P1–P4 exits) and §20.4 (deviations); docs/dev/analyzers-status.md; code under src/Cloudflare.Workers (HTTP, Bindings, DurableObjects, Workflows); samples/Jobs (cron, queues), samples/Counter, samples/Onboarding, samples/Orders.
- Workers: [HttpRoute] handlers, structured ILogger<T> logging, [Var]/[Secret] variables and secrets (the slide says "secrets"). Cron and queue consumers delivered in P2 (local cron through /cdn-cgi/handler/scheduled). Streaming bodies are deferred (brief §1A). Email handlers, Browser Rendering and Containers are out of scope for v1 (brief §4).
- Durable Objects: P3. Alarms: DurableObjectStorage.SetAlarmAsync and the OnAlarm handler exist; the PT-COLD chapter covers alarm activation. Lending and the lock: DEC-73, still provisional (§20.4: not exercised deployed). Not yet, all Should and deferred in P3a (IMP-48): US-DO-07 WebSockets/hibernation; "typed durable objects" on the slide covers US-DO-09 DurableObject<TState> and US-DO-13 DeletedDurableObject.
- Workflows: P4. WorkflowStep has SleepAsync, SleepUntilAsync, WaitForEventAsync; RetryPolicy(Limit, Delay, Backoff). Human in the loop: WorkflowStep.WaitForEventAsync<T>(name, type, timeout) (src/Cloudflare.Workers/Workflows/WorkflowStep.cs:99); a client sends the event with WorkflowInstance.SendEventAsync<T> (WorkflowClient.cs:115). The Onboarding sample's approval flow waits at samples/Onboarding/OnboardingWorkflow.cs:39, is approved over HTTP in samples/Onboarding/Handlers.cs:38, and is tested in tests/Onboarding.Tests/WorkflowTests.cs.
  Instances: src/Cloudflare.Workers/Workflows/WorkflowClient.cs provides CreateAsync/CreateBatchAsync, GetAsync, StatusAsync, Pause/Resume/Terminate/RestartAsync (on the instance) and SendEventAsync; only listing all instances is missing.
  Determinism analyzers CFW0002, CFW0005, CFW0019, CFW0020 are delivered (not on the slide). §20.4: instance listing (US-WF-09, Should) is the "Not yet" item; also deferred, not on the slide: the Durable Functions façade (US-WF-08, Could); deployed replay is not observed (covered by the simulator EvictAsync test only). Workflow dead-runtime recovery is only partly observable locally (§20.4).
-->

---

## What is available? (2/2): Bindings and tooling

| | Available in the POC | Not yet |
|---|---|---|
| **Bindings** | D1 (with migrations), KV, R2, Queues, Durable Objects, Workflows, service bindings (fetch only) | Typed RPC between Workers; Workers AI, Vectorize, Hyperdrive, Analytics Engine |
| **Tooling** | `dotnet new` templates, Roslyn analyzers, local test kit (with a D1 fake), VS Code tasks and debugging | Visual Studio extension; Windows and Linux |

<style scoped>table { font-size: 0.68em; }</style>

<!--
Sources: specs/02-specification.md §20.4 and §9.5; docs/dev/analyzers-status.md; docs/dev/decisions-log.md (IMP-68, IMP-72); specs/00-project-brief.md §4.
- Bindings: D1 with migrations (cf d1 migrations apply) and the SQLite-backed D1Fake; KV ([KvNamespace]), R2 ([R2Bucket]), queues ([QueueProducer], [QueueConsumer]; JSON-only bodies), Durable Object and Workflow bindings. Service bindings: IMP-72, [ServiceBinding] with FetchAsync only; typed RPC is US-ENV-08 (Should). A deployed cross-Worker service call is untested (§20.4).
- Not yet, bindings: D1 WithSession and GetBookmark (US-D1-06, Should); [QueueOutput] (US-TRG-03, Should). Workers AI, Hyperdrive and Analytics Engine are Could (US-ENV-09, spec §7.3, planned as separate packages); a grep of src/ found none delivered. Vectorize is not in the spec at all.
- Out of scope for v1 (brief §4): Email handlers, Browser Rendering and Containers.
- Tooling: IMP-68, 7 template short names (cfworker, cfworker-handler, cfdurableobject, cfworkflow, cfmigration, cfbinding, cfenv). Analyzers: CFW0001–CFW0017 and CFW0090 delivered, plus CFW0018 (porting), CFW0019/0020 (workflow), CFW0021 (scope hint); no Must deferred. Code fixes: only CFW0002 (step wrap), CFW0004 (cron) and the CFW0018 rename are delivered; most are Should and deferred (US-GEN-03). Build gates: startup budget CFW2002 (500 ms), size budget, node-compat and IL guards. VS Code: tasks and launch config in the template (spec §9.5). Visual Studio/VSIX are post-POC (03-vs-spec.md); macOS first, Linux where cheap, Windows post-POC (§20.4).
-->

---

## What a typical API looks like: handlers

```csharp
// samples/Todo/src/Todo.Worker/Handlers/TodoHandlers.cs
public class TodoHandlers(TodoService todos, ILogger<TodoHandlers> logger)
{
    [CloudflareWorker("GetTodo")]
    public async Task<WorkerResponse> Get(
        [HttpRoute("GET", "todos/{id:long}")] WorkerRequest req, long id, WorkerContext context)
    {
        var todo = await todos.GetAsync(id, context.CancellationToken);
        return todo is null ? NotFound(req, id) : Ok(req, todo);   // catch (D1Exception) elided
    }

    [CloudflareWorker("CreateTodo")]
    public async Task<WorkerResponse> Create([HttpRoute("POST", "todos")] WorkerRequest req, WorkerContext context)
    {
        var (input, errors) = await ReadAsync(req);
        // … validate, call todos.CreateAsync(input!, …), answer 201 + Location
    }
}
```

<!--
Real code from samples/Todo, trimmed (a try/catch for D1Exception and the validation body are elided and marked). Points to make:
- Constructor injection: TodoService and ILogger<T> come from DI, registered in Program.cs with builder.Services.AddScoped<TodoService>().
- [CloudflareWorker] marks the handler; [HttpRoute("GET", "todos/{id:long}")] on the trigger parameter. The :long constraint makes /todos/abc a 404.
- Same shape as an Azure Functions isolated worker, with Cloudflare names (DEC-58).
- Logging: exactly one structured entry per operation, with named holes; bodies and titles are never logged.
-->

---

## What a typical API looks like: Env and rows

```csharp
[WorkerEnv]
public partial class Env
{
    [D1Database("todo-db")]
    public partial D1Database Db { get; }
}

[D1Row]
public sealed partial record TodoItem(
    long Id, string Title, string? Notes, bool Completed,
    string? DueDate, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt);

// in TodoService: Db.Prepare("SELECT … WHERE id = ?").Bind(id).AllAsync<TodoItem>()
```

> **Source generators emit the binding and row mappers**

<!--
Why: there is no reflection on Workers (no runtime code generation, and EF Core is out), so the binding and the row mapper are generated at build time instead. The generator emits the typed Env binding into cloudflare.dotnet.ts (imported by the user-owned cloudflare.config.ts) and the [D1Row] mapper: no reflection, no EF Core.
Real code from samples/Todo (Env.cs and Models.cs, with the doc comments removed). The last line is a pattern paraphrased from the Todo README ("Prepare(...).Bind(...).AllAsync<TodoItem>()"), shown as a comment, not compiled code.
[D1Row] maps columns to the record, e.g. DueDate is column due_date. Ids stay far below 2^53.
The sample has 32 unit tests on the test kit's D1Fake, which run on CoreCLR in about 1 s without workerd.
-->

---

<!-- _class: lead -->

# Demo

- `dotnet new cfworker`: a project from the template
- `cf dev`: run it locally
- CRUD against **D1**, with structured logs
- Deploy behind **Cloudflare Access**

<!--
Full presenter script with commands, expected output and fallbacks: demo.md (same folder). Order follows samples/Todo/README.md.
1. Create:   dotnet new cfworker -n Demo   (then: npm install)
2. Local D1: npm run migrate:local
3. Build:    dotnet publish -c Release      (builds bin/worker)
4. Run:      npm run dev                    (cf dev on http://localhost:8787)
5. CRUD:
   curl -i -X POST localhost:8787/todos -H 'content-type: application/json' -d '{"title":"Buy milk"}'
   curl 'localhost:8787/todos?completed=false&limit=10'
6. Logs: look at the Worker's structured log lines (one entry per operation); deployed: cf observability tail
7. Deploy: the Todo README flow: cf d1 create, cf d1 migrations apply, npm run deploy (never cf deploy directly: predeploy runs the bundle scan and build-stamp check).
   Behind Access, the repo harness does it all with teardown:  node eng/e2e/cli/e2e.mjs todo
Tear down afterwards: cf workers delete "$CFW_WORKER_NAME" --force, then cf d1 delete "$CFW_D1_ID" --force.
Prerequisites: .NET SDK 11.0.100 with the wasm-tools workload, Node LTS, cf auth login.
-->
