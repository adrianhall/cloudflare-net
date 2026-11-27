# Analyzer status (spec §9.4, P5)

MoSCoW comes from `specs/01-requirements.md`: US-GEN-02 (core set CFW0001–CFW0017, **Must**), US-GEN-03 (code fixes, **Should**), US-GEN-06 (CFW0018, **Should**), US-WF-07 (determinism, **Must**). Every diagnostic has a page in `docs/diagnostics/` and a descriptor `helpLinkUri` (checked by a meta-test).

| ID | What | MoSCoW | Status | Where / tests | Code fix | Scope |
| --- | --- | --- | --- | --- | --- | --- |
| CFW0001 | handler needs exactly one trigger parameter | Must | delivered (P2) | HandlerGenerator, P2 generator tests | deferred (Should): "Add `[HttpRoute]`" | everywhere (attribute-driven) |
| CFW0002 | non-deterministic API in a workflow outside a step | Must (US-WF-07) | delivered (P4) | WorkflowAnalyzer, AT-CFW0002 | **delivered** (`StepWrapCodeFixProvider`) | everywhere (determinism of workflow code) |
| CFW0003 | `[DurableObject]`/`[Workflow]`/`[WorkerEnv]`/`[D1Row]` must be partial, public, non-generic | Must | delivered (P2) | generators | deferred (Should): "Make partial" | everywhere (attribute-driven) |
| CFW0004 | 6-field or invalid cron | Must | delivered (P2, IMP-49) | HandlerGenerator, CronValidator | **delivered** (`CronCodeFixProvider`) | everywhere (attribute-driven) |
| CFW0005 | step name constant and unique | Must (US-WF-07) | delivered (P4) | WorkflowAnalyzer | none in the spec | everywhere (determinism of workflow code) |
| CFW0006 | type not covered by a `JsonSerializerContext`, or reflection `JsonSerializer` | Must | delivered (P2) | JsonContextGenerator | deferred (Should): "Add `[JsonSerializable]`" | Worker projects only |
| CFW0007 | blocking wait on a Task (not after the task was awaited, incl. via `WhenAll`) | Must | **delivered (P5)** | CoreAnalyzer, AT-CORE | deferred (Should): "Convert to `await`" | Worker projects only |
| CFW0008 | trim-unsafe reflection or dynamic code | Must | **delivered (P5)** | CoreAnalyzer | none in the spec | Worker projects only |
| CFW0009 | env binding name invalid or duplicate | Must | delivered (P2) | EnvGenerator | deferred (Should): rename | everywhere (attribute-driven) |
| CFW0010 | unresolvable service registration | Must | delivered (P2) | EnvGenerator | none | everywhere (attribute-driven) |
| CFW0011 | unsupported type or reserved name in a DO RPC signature | Must | delivered (P3) | DurableObjectGenerator | none | everywhere (attribute-driven) |
| CFW0012 | ambiguous HTTP routes | Must | delivered (P2) | HandlerGenerator | none | everywhere (attribute-driven) |
| CFW0013 | `TransactionSync` given an awaitable | Must | delivered (P3, IMP-56) | TransactionAnalyzer | none | everywhere (attribute-driven) |
| CFW0014 | mutable static state (`[ThreadStatic]` is not exempt: one thread, shared by every request) | Must | **delivered (P5)** | CoreAnalyzer | none | Worker projects only |
| CFW0015 | possible secret literal | Must | **delivered (P5; P5 gate)**: the name rule (ApiKey, SecretKey, PrivateKey, AccessKey, SigningKey, `*Token`, `*Password`, `*Secret`; not CacheKey, PrimaryKey, …) applies to the decorated property for `[Var(Default = …)]`, plus the high-entropy value rule | CoreAnalyzer | deferred (Should): "Convert to `[Secret]`" | Worker projects only |
| CFW0016 | `HttpClient` / threading APIs | Must | **delivered (P5)** | CoreAnalyzer | none | Worker projects only |
| CFW0017 | `decimal` in a `[D1Row]` | Must | delivered (P2) | D1RowGenerator | deferred (Should): "Change to `long …Cents`" | everywhere (attribute-driven) |
| CFW0018 | porting from Azure Functions names | Should | **delivered (P5)**, cheap: syntax-only analyzer plus a rename fix | PortingAnalyzer, AT-CFW0018 | rename **delivered**; the argument conversions (`[HttpTrigger]` → stacked `[HttpRoute]`, 6-field `[TimerTrigger]` cron) deferred (Should/Could) | Worker projects only |
| CFW0019 | a `step.*` task dropped (new, US-WF-07 "unawaited steps") | Must | delivered (P4 gate, IMP-65) | WorkflowAnalyzer | none | everywhere (determinism of workflow code) |
| CFW0020 | step body changes a captured variable (new, US-WF-07) | Must | delivered (P4 gate, IMP-65) | WorkflowAnalyzer | none | everywhere (determinism of workflow code) |
| CFW0021 | SDK handler, Durable Object or Workflow attributes in a project that is not a Worker project (names `CloudflareWorkerProject` to opt in) | review fix (not in §9.4) | delivered (DX round) | WorkerScopeAnalyzer, AT in CoreAnalyzerTests, MT-SCOPE | none | everywhere (reported once, only where the property is not true) |
| CFW2012 | AOT hint (Info): Worker project with a `JsonSerializerContext` declaring `[JsonSerializable]`, `CloudflareAot` unset, hint on | DEC-66, §9.1 | delivered (final gate) | AotHintAnalyzer, AotHintTests, MT-AOT-HINT (AotHintBuildTests) | none | Worker projects only (reported once) |
| CFW0090 | internal binding error (generator) | Must (HTTP-01) | delivered (P2) | HandlerGenerator | none | everywhere (attribute-driven) |

**Deferred Musts: none.** All of CFW0001–CFW0017 and CFW0090 are delivered. Deferred items are all Should-level code fixes of US-GEN-03 (CFW0001, 0003, 0006, 0007, 0009, 0015, 0017) and the argument conversions of CFW0018. The SDK's own build diagnostics (CFW2xxx, e.g. CFW2014 test-hooks build refused for deployment) are separate from §9.4.

## Scope (F-14): which project gets which rule

`Cloudflare.Workers.Sdk` sets `CloudflareWorkerProject=true` and makes it compiler-visible (`build_property.CloudflareWorkerProject`); `Cloudflare.Workers` ships the same `CompilerVisibleProperty` in `build`/`buildTransitive` for a project that sets the property itself. The analyzers and the JSON generator check it:

- **Worker projects only:** the reflection-`JsonSerializer` part of CFW0006 (JSON must be source-generated in a Worker: a test project may use reflection-based `JsonSerializer`; the uncovered-type error of CFW0006 for the SDK's own APIs is reported **everywhere**), CFW0007 (a blocking wait deadlocks only the single-threaded Worker runtime), CFW0008 (trim/dynamic code), CFW0014 (static state shared by the isolate), CFW0015 (secrets in source), CFW0016 (`HttpClient` and threads in browser-wasm), CFW0018 (porting hints).
- **Class libraries** that hold Worker code opt in with `<CloudflareWorkerProject>true</CloudflareWorkerProject>`; until they do, CFW0021 (Info, once per compilation) names the property ([Worker projects](../worker-projects.md)).
- **Everywhere the code is compiled:** the determinism rules CFW0002, CFW0005, CFW0019, CFW0020 (a workflow's `RunAsync` can sit in a library), and the rules driven by the SDK's own attributes and types (CFW0001, 0003, 0004, 0009, 0010, 0011, 0012, 0013, 0017, 0090): they only fire where `[CloudflareWorker]`, `[WorkerEnv]`, `[DurableObject]`, `[D1Row]` and the like are used.
- Test projects and class libraries that reference the runtime therefore get no Worker rules (the `Cloudflare.Workers.Tests` project no longer needs `NoWarn` for CFW0007 and CFW0015; Todo's `.editorconfig` suppression is gone). Tests: `CoreAnalyzerTests` (both project kinds for every Worker-only rule, CFW0006 through the generator, the attribute-driven CFW0003 in both, the workflow rules in a non-Worker project).
- **CFW0015 entropy rule:** a literal that contains braces, brackets, quotes, a colon or whitespace is structured text (JSON, a sentence, `key:value`), never a "random secret"; the name rule is unchanged.


## Build and tool diagnostics

The table above is the Roslyn analyzers and generators. The MSBuild and Node-tool diagnostics have their own pages in `docs/diagnostics/`; the ones added in the final gate:

| ID | What | Severity | Raised by | Tests |
| --- | --- | --- | --- | --- |
| CFW2002 | Worker Startup Time over `CloudflareStartupBudgetMs` (one gate of 500 ms, IMP-78) | Error | `tools/cfw-startup.mjs`, the template's `postdeploy` | MT-STARTUP-GATE (`startup.test.mjs`), e2e `startupGate` |
| CFW2010 | Node compat on (compat date from 2026-08-04 without the `no_` flags, or an explicit `nodejs_compat*`) | Warning at publish, Error in `predeploy` | `tools/cfw-nodecompat.mjs` | MT-NODECOMPAT, WT-NODECOMPAT |
| CFW2017 | IL-stripped assembly in an interpreter bundle, AOT bundle mismatch (fails closed) | Error | `tools/cfw-stage.mjs`, `tools/cfw-il.mjs` | MT-IL-GUARD, MT-AOT-SWITCH |
