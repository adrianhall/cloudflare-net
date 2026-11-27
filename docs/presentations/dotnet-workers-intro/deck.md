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

- **Who:** .NET teams, Azure Functions and ASP.NET Core teams in particular
- **Why:** they already have C# skills and C# code, and don't want a rewrite in another language
- **Why Workers:** low latency at the edge, close to users
- **Today:** Workers supports JS/TS, Python and Rust, but **no supported .NET path**

<!--
Brief §1 and §2: "No .NET on Workers. .NET teams (and Azure Functions teams in particular) cannot use Workers, Durable Objects or Workflows without rewriting in another language."
Personas in brief §6: Priya (Azure Functions developer), Sam (.NET developer new to Cloudflare), Jo (Cloudflare/JS developer adding .NET), Dana (platform engineer).
Edge latency is the motivation for Workers itself; the repo does not quantify it, so do not quote a number.
-->

---

## Why .NET won't "just work" on Workers (1/2)

- **No process, no CoreCLR.** Workers are V8 isolates, so .NET runs as **WebAssembly** (Mono `browser-wasm`, as in Blazor)
- **The stock loader doesn't fit.** `dotnet.js` assumes a browser or Node; a publish-time **patch set (P1–P6)** is needed. A major .NET version broke 5 of 6 patches, so a CI canary guards it
- **No runtime code generation.** No JIT, no reflection-emit: trimming and **source generators** replace reflection. No EF Core; D1 uses plain SQL with generated row mappers
- **One thread, one shared event loop.** K concurrent async requests on one isolate: **1 succeeds, K−1 fail**. Fix: a per-isolate call lock

<!--
Facts and sources:
- Brief §1: Mono browser-wasm, same family as Blazor WebAssembly. Brief §2 item 2: the stock loader compiles wasm from bytes at runtime and the Mono jiterpreter generates wasm at runtime; Workers forbid both.
- The loader patch set (P1–P6) is applied at publish time; each patch asserts its exact match count for the tested runtime version. A major .NET version broke 5 of 6, so there is a tested-version list and a CI canary on every servicing release.
- Concurrency: with K concurrent requests awaiting async C# on one isolate, exactly one succeeded and K−1 failed ("Worker's code had hung"). A per-isolate call lock fixes it for Worker fetch and Durable Objects; 3,000 local and 3,900 deployed bursts of 16 showed 0 stuck holders.
- Brief §4: EF Core non-goal. G10: trim-safe, reflection-free.
-->

---

## Why .NET won't "just work" on Workers (2/2)

- **Cold start.** The runtime starts on the first request. POC, hello: startup **20 ms**, cold CPU **90 ms p50 / 170 ms p95**, upload **2,871 KiB** (about 2.8 MiB). Todo (D1): **3,582 KiB**, startup 16–21 ms. Durable Object cold first request: CPU **209 / 392 ms** p50 / p95, about 120 ms of it first storage use
- **Memory and CPU limits.** 128 MB per isolate, linear memory never shrinks; Free plan allows 10 ms CPU and every cold request exceeds it, so **Paid is the baseline**
- **Bindings are JS objects.** D1, KV, R2, Queues need a typed .NET surface and marshalling; integers beyond **2^53** can't cross exactly, so the mapper throws
- **JS-class lifecycles.** Durable Objects and Workflows are exported JS classes; Workflows memoize steps by name, so code must be deterministic

<!--
Facts and sources:
- POC numbers on the slide, from docs/dev/worklog.md ("Final deployed verification on 0175fd6", "DX round review fixes (IMP-75) and the republish comparison", IMP-76). All measured from one vantage: this Mac in AMS, deployed Workers, fresh version per run.
  - hello, run 0gzvwki9: startup 20 ms; PT-COLD n=10 cold CPU p50 90 / p95 170 / max 171 ms. Upload 2,871 KiB (gzip 1,053) is from the earlier hello run 0gzrm82a on the previous commit; the republished bundle differs only by stamp and PE metadata (98-148 bytes per file), no IL differs.
  - Todo, run 0gzsb0lu: upload 3,582 KiB (gzip 1,303), startup 16 ms; the republish run 0gzw4u4a reported startup 21 ms.
  - Durable Object cold first request (Counter, n = 34, run 0gzsgdfu): CPU p50 209 / p95 392.5 / max 497 ms. IMP-76: storage first use is about 120 ms of CPU at p95 (86 ms at p50); the same Counter without storage in its first event was p95 271 ms.
  - Cold requests are common while isolates warm up: after a deploy, or after idling.
- Memory: 128 MB per isolate including wasm linear memory; linear memory grows in 20 % steps and never shrinks, so the runtime is tuned (smaller GC nursery) and payloads are capped.
- Free plan: every cold request exceeds the 10 ms CPU limit, so Paid is the baseline. The Free-plan error 1102 is inferred from the limits page, not tested.
- Bindings: DEC-27: the D1 mapper throws on integers beyond ±2^53 rather than truncate; use TEXT ids or CAST(x AS TEXT).
- DO and Workflows: brief §2 item 3 (must be exported JS classes); brief §1 (name-keyed step memoization, not Durable Functions history replay); analyzers catch determinism mistakes (brief §2 item 4).
-->

---

## What a good .NET experience needs

| | |
|---|---|
| **Build and tooling** | `dotnet new` templates and VS Code; `dotnet build/test/publish` produces a Worker folder; `cf` builds and deploys it with a generated `cloudflare.dotnet.ts` |
| **Programming model** | Attribute-based handlers in the Azure Functions style; `Program.cs` builder; DI |
| **Bindings** | Typed `Env`: D1, KV, R2, Queues, DOs, Workflows |
| **Test and observe** | Test kit with a D1 fake; analyzers for Worker pitfalls; structured logging; `cf dev` locally |
| **Deploy** | Behind Cloudflare Access; size and time **budgets at 50 % of platform limits** |

<!--
Sources: brief §1 (programming model, templates), §3 goals G1–G10, §5 deliverables D1–D8, §7.2 budgets.
- Templates: dotnet new cfworker, plus cfworker-handler, cfdurableobject, cfworkflow, cfmigration, cfbinding.
- Build: SDK Cloudflare.Workers.Sdk on Microsoft.NET.Sdk.WebAssembly; the generator emits cloudflare.dotnet.ts, imported by the user-owned cloudflare.config.ts (D4).
- Test kit: Cloudflare.Workers.Testing (D7), SQLite-backed D1 fake; desktop unit tests on CoreCLR.
- Analyzers: CFW0001... with code fixes (D3).
- Access: the e2e harness deploys behind Cloudflare Access.
- Budgets: brief §7.2, "50 % of the documented platform limits" (user decision, v0.11): upload ≤ 32 MiB, startup_time_ms ≤ 500 ms, memory ≤ 64 MB, cold CPU ≤ 15 s; Paid plan baseline.
-->

---

## Constraints: what you'll run into

- **One async .NET call at a time per isolate.** Scale comes from more isolates; about 18–21 req/s for a 50 ms call. A waiter that times out gets a **503 with `X-CFW-Reason`**
- **Cold first request.** Hello CPU p95 **170 ms**; Durable Object p95 about **392 ms**, about 120 ms of it first storage use
- **Memory: 128 MiB per isolate.** HTTP samples peak at about 48–50 MiB (P999). **Workflows use more**: a ~1 MiB step output reached **72.4 MiB**. Keep step outputs small; put large payloads in R2/KV. Workflow memory work is in progress
- **No reflection JSON, no EF Core.** Declare a `JsonSerializerContext`; `[D1Row]` mappers are source-generated; analyzers flag reflection (CFW0006)
- **Integers above 2^53 throw.** Read them as text: `CAST(x AS TEXT)`
- **Debugging:** breakpoints in desktop unit tests only; in `cf dev`/workerd use the structured logs
- **Paid plan baseline** (Free's 10 ms CPU isn't viable); tooling is macOS-first

<!--
Sources (spec = specs/02-specification.md, log = docs/dev/decisions-log.md, wl = docs/dev/worklog.md):
- Call lock: DEC-70 and §5.2 throughput note: async managed work is serialised per isolate; per-isolate async throughput is about 1 / call latency (about 18–21 req/s for a 50 ms call, about 2 req/s at 500 ms); sync calls are unaffected. DEC-69/§7: a waiter beyond CloudflareLockTimeoutMs (default 30000) gets 503 with X-CFW-Reason: lock-timeout (also runtime-suspect, lock-reentry), Retry-After: 1. Advice: keep async managed calls short, do I/O in one batched host call, prefer sync handlers for CPU-only work.
- Cold start: wl "Final deployed verification on 0175fd6" and "DX round review fixes (IMP-75)": hello cold CPU p50 90 / p95 170 ms. wl IMP-76: Durable Object cold first request p50 209 / p95 392.5 ms (n = 34); first use of managed SQL/KV storage is about 120 ms at p95 (86 ms at p50). The runtime starts on the first request (Lazy is the only mode, DEC-15). One vantage, AMS.
- Memory: log IMP-80 (deployed isolate memory from the GraphQL analytics, P999): hello 50.2 MiB, Todo 48.1, Counter Worker 48.2, Onboarding HTTP 40.0; the Onboarding workflow with a ~1 MiB step output reached P99/P999 72.4 MiB (P50 65.0), over the 64 MiB budget gate (50 % of 128 MiB); the gate was not raised. The user has said Workflow memory work is in progress; say so rather than promising a fix. Deployed isolate memory includes the wasm linear memory.
- JSON: log IMP-22: the user declares a JsonSerializerContext; CFW0006 flags an uncovered type or reflection JsonSerializer overload (Worker projects only, docs/dev/analyzers-status.md). EF Core is a non-goal (brief §4); D1 uses plain SQL.
- 2^53: DEC-27 (D1 mapper throws beyond ±2^53) and §20.2 P3 numeric range (SqlCursor.Raw() and typed reads throw for numbers ≥ 2^53; use CAST(x AS TEXT)).
- Debugging: spec §9.5, US-SDK-07 (unit tests, test (debug) task); stepping inside workerd is a deferred investigation (§12.8), US-DX-12 is a Could.
- Paid: DEC-16 (every cold request exceeds the Free plan's 10 ms CPU limit). macOS only; Linux where cheap, Windows post-POC (§20.4, last row); Visual Studio is post-POC (03-vs-spec.md).
-->

---

## What is available? (1/2): Runtime

| | Available in the POC | Not yet |
|---|---|---|
| **Workers** | `[HttpRoute]` handlers, cron, queue consumers, `[Var]`/`[Secret]`, structured `ILogger<T>` | Streaming bodies |
| **Durable Objects** | RPC and `fetch`, SQL (`SqlCursor`) and KV-style storage, alarms, typed stubs, call lock and lending | WebSockets and hibernation, `DurableObject<TState>`, `DeletedDurableObject` |
| **Workflows** | `RunAsync` with durable steps, retry policy, sleep, wait for event, client; analyzers CFW0002/0005/0019/0020 | Instance listing, Durable Functions façade; deployed replay not observed |

<style scoped>table { font-size: 0.68em; }</style>

<!--
Sources: specs/02-specification.md §20.2 (phases P1–P4 exits) and §20.4 (deviations); docs/dev/analyzers-status.md; code under src/Cloudflare.Workers (HTTP, Bindings, DurableObjects, Workflows); samples/Jobs (cron, queues), samples/Counter, samples/Onboarding, samples/Orders.
- Workers: cron and queue consumers delivered in P2 (local cron through /cdn-cgi/handler/scheduled). Streaming bodies are deferred (brief §1A). Email handlers, Browser Rendering and Containers are out of scope for v1 (brief §4).
- Durable Objects: P3. Alarms: DurableObjectStorage.SetAlarmAsync and the OnAlarm handler exist; the PT-COLD chapter covers alarm activation. Lending and the lock: DEC-73, still provisional (§20.4: not exercised deployed). Not yet, all Should and deferred in P3a (IMP-48): US-DO-07 WebSockets/hibernation, US-DO-09 DurableObject<TState>, US-DO-13 DeletedDurableObject.
- Workflows: P4. WorkflowStep has SleepAsync, SleepUntilAsync, WaitForEventAsync; RetryPolicy(Limit, Delay, Backoff). Determinism analyzers CFW0002, CFW0005, CFW0019, CFW0020 delivered. §20.4: deployed replay not observed (covered by the simulator EvictAsync test only); instance listing (US-WF-09, Should) and the Durable Functions façade (US-WF-08, Could) deferred. Workflow dead-runtime recovery is only partly observable locally (§20.4).
-->

---

## What is available? (2/2): Bindings and tooling

| | Available in the POC | Not yet |
|---|---|---|
| **Bindings** | D1 (SQL, migrations, test fake), KV, R2, Queues (producer and consumer, JSON bodies), Durable Object and Workflow bindings, service bindings (**fetch only**) | Typed RPC over service bindings, D1 `WithSession`, `[QueueOutput]` |
| **Tooling** | `dotnet new` templates (7 short names), analyzers CFW0001–CFW0021, build, size and startup gates, test kit with D1 fake, VS Code tasks | Most code fixes, Visual Studio extension, Windows/Linux matrix |

<style scoped>table { font-size: 0.68em; }</style>

<!--
Sources: specs/02-specification.md §20.4 and §9.5; docs/dev/analyzers-status.md; docs/dev/decisions-log.md (IMP-68, IMP-72).
- Bindings: D1 with migrations (cf d1 migrations apply) and the SQLite-backed D1Fake; KV ([KvNamespace]), R2 ([R2Bucket]), queues ([QueueProducer], [QueueConsumer]; JSON-only bodies), DO and Workflow bindings. Service bindings: IMP-72, [ServiceBinding] with FetchAsync only; typed RPC is US-ENV-08 (Should). Not yet: D1 WithSession and GetBookmark (US-D1-06), [QueueOutput] (US-TRG-03), both Should. A deployed cross-Worker service call is untested (§20.4).
- Tooling: IMP-68, 7 template short names (cfworker, cfworker-handler, cfdurableobject, cfworkflow, cfmigration, cfbinding, cfenv). Analyzers: CFW0001–CFW0017 and CFW0090 delivered, plus CFW0018 (porting), CFW0019/0020 (workflow), CFW0021 (scope hint); no Must deferred. Code fixes: only CFW0002 (step wrap), CFW0004 (cron) and the CFW0018 rename are delivered; the rest are Should and deferred (US-GEN-03). Build gates: startup budget CFW2002 (500 ms), size budget, node-compat and IL guards. Visual Studio/VSIX are post-POC (03-vs-spec.md); macOS first, Linux where cheap.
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

- The generator emits the binding in **`cloudflare.dotnet.ts`** and the row mapper: **no reflection, no EF Core**

<!--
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
