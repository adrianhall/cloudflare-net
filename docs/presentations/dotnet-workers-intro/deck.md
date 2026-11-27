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
- **The stock loader doesn't fit.** `dotnet.js` assumes a browser or Node; a publish-time **patch set (P1–P6)** is needed. A major .NET version broke 5 of 6 patches (S11), so a CI canary guards it
- **No runtime code generation.** No JIT, no reflection-emit: trimming and **source generators** replace reflection. No EF Core; D1 uses plain SQL with generated row mappers
- **One thread, one shared event loop.** K concurrent async requests on one isolate: **1 succeeds, K−1 fail** (S5, S10). Fix: a per-isolate call lock

<!--
Facts and sources:
- Brief §1: Mono browser-wasm, same family as Blazor WebAssembly. Brief §2 item 2: the stock loader compiles wasm from bytes at runtime and the Mono jiterpreter generates wasm at runtime; Workers forbid both.
- S1 result: "The stock loader cannot be driven unmodified, but a small, assertion-guarded publish-time patch set is enough (P1–P6, B1)".
- S11 result: against .NET 10 (10.0.14 vs 11.0.0 pack) P1, P3, P5 and P6 fail their counts and P2 passes its count but breaks silently. Spec TR-1: "a major version broke 5 of 6 required patches". Mitigations: exact counts per tested version, tested-version list, CI canary.
- Brief §4: EF Core non-goal. G10: trim-safe, reflection-free.
- S5 §6: with K concurrent requests awaiting async C#, exactly one succeeds and K−1 fail within 4–21 ms ("Worker's code had hung"). S10: host-level lock fixes it; spec v0.10 says DEC-69 settled for Worker fetch and Durable Objects, with 3,000 local and 3,900 deployed K=16 bursts and 0 stuck holders.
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
  - Cold requests are common while isolates warm up: after a deploy, or after idling (spike S2).
- Spike reference (S2, earlier build, not the POC): hello cold CPU 44 ms p50 / 90 p95 (AMS), Orders 143 / 296, DO activation 112 / 188, chain 169 / 333; hello 3.10 MiB (brief §7.2). IAD was 2-4x AMS; slowest Orders cold request 589 ms. Startup time 14-41 ms (S1). Free plan: DEC-16: every cold request measured exceeds the 10 ms CPU limit; the 1102 outcome is inferred from the limits page, not tested.
- Memory: 128 MB per isolate including wasm linear memory; S8: linear memory is 1.4–3.3x the live managed heap, grows in 20 % steps and never shrinks; 20 MB live plus churn peaks at 80–96 MiB.
- Free plan: DEC-16. Note that the Free-plan 1102 consequence is inferred from the limits page, not tested.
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
- Access: spikes and the e2e harness deploy behind Cloudflare Access (DEC-63).
- Budgets: brief §7.2, "50 % of the documented platform limits" (user decision, v0.11): upload ≤ 32 MiB, startup_time_ms ≤ 500 ms, memory ≤ 64 MB, cold CPU ≤ 15 s; Paid plan baseline.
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
Order follows samples/Todo/README.md.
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
