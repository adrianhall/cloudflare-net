# Analyzer status (spec §9.4, P5)

MoSCoW comes from `specs/01-requirements.md`: US-GEN-02 (core set CFW0001–CFW0017, **Must**), US-GEN-03 (code fixes, **Should**), US-GEN-06 (CFW0018, **Should**), US-WF-07 (determinism, **Must**). Every diagnostic has a page in `docs/diagnostics/` and a descriptor `helpLinkUri` (checked by a meta-test).

| ID | What | MoSCoW | Status | Where / tests | Code fix |
| --- | --- | --- | --- | --- | --- |
| CFW0001 | handler needs exactly one trigger parameter | Must | delivered (P2) | HandlerGenerator, P2 generator tests | deferred (Should): "Add `[HttpRoute]`" |
| CFW0002 | non-deterministic API in a workflow outside a step | Must (US-WF-07) | delivered (P4) | WorkflowAnalyzer, AT-CFW0002 | **delivered** (`StepWrapCodeFixProvider`) |
| CFW0003 | `[DurableObject]`/`[Workflow]`/`[WorkerEnv]`/`[D1Row]` must be partial, public, non-generic | Must | delivered (P2) | generators | deferred (Should): "Make partial" |
| CFW0004 | 6-field or invalid cron | Must | delivered (P2, IMP-49) | HandlerGenerator, CronValidator | **delivered** (`CronCodeFixProvider`) |
| CFW0005 | step name constant and unique | Must (US-WF-07) | delivered (P4) | WorkflowAnalyzer | none in the spec |
| CFW0006 | type not covered by a `JsonSerializerContext`, or reflection `JsonSerializer` | Must | delivered (P2) | JsonContextGenerator | deferred (Should): "Add `[JsonSerializable]`" |
| CFW0007 | blocking wait on a Task (not after the task was awaited, incl. via `WhenAll`) | Must | **delivered (P5)** | CoreAnalyzer, AT-CORE | deferred (Should): "Convert to `await`" |
| CFW0008 | trim-unsafe reflection or dynamic code | Must | **delivered (P5)** | CoreAnalyzer | none in the spec |
| CFW0009 | env binding name invalid or duplicate | Must | delivered (P2) | EnvGenerator | deferred (Should): rename |
| CFW0010 | unresolvable service registration | Must | delivered (P2) | EnvGenerator | none |
| CFW0011 | unsupported type or reserved name in a DO RPC signature | Must | delivered (P3) | DurableObjectGenerator | none |
| CFW0012 | ambiguous HTTP routes | Must | delivered (P2) | HandlerGenerator | none |
| CFW0013 | `TransactionSync` given an awaitable | Must | delivered (P3, IMP-56) | TransactionAnalyzer | none |
| CFW0014 | mutable static state (`[ThreadStatic]` is not exempt: one thread, shared by every request) | Must | **delivered (P5)** | CoreAnalyzer | none |
| CFW0015 | possible secret literal | Must | **delivered (P5; P5 gate)**: the name rule (ApiKey, SecretKey, PrivateKey, AccessKey, SigningKey, `*Token`, `*Password`, `*Secret`; not CacheKey, PrimaryKey, …) applies to the decorated property for `[Var(Default = …)]`, plus the high-entropy value rule | CoreAnalyzer | deferred (Should): "Convert to `[Secret]`" |
| CFW0016 | `HttpClient` / threading APIs | Must | **delivered (P5)** | CoreAnalyzer | none |
| CFW0017 | `decimal` in a `[D1Row]` | Must | delivered (P2) | D1RowGenerator | deferred (Should): "Change to `long …Cents`" |
| CFW0018 | porting from Azure Functions names | Should | **delivered (P5)**, cheap: syntax-only analyzer plus a rename fix | PortingAnalyzer, AT-CFW0018 | rename **delivered**; the argument conversions (`[HttpTrigger]` → stacked `[HttpRoute]`, 6-field `[TimerTrigger]` cron) deferred (Should/Could) |
| CFW0019 | a `step.*` task dropped (new, US-WF-07 "unawaited steps") | Must | delivered (P4 gate, IMP-65) | WorkflowAnalyzer | none |
| CFW0020 | step body changes a captured variable (new, US-WF-07) | Must | delivered (P4 gate, IMP-65) | WorkflowAnalyzer | none |
| CFW0090 | internal binding error (generator) | Must (HTTP-01) | delivered (P2) | HandlerGenerator | none |

**Deferred Musts: none.** All of CFW0001–CFW0017 and CFW0090 are delivered. Deferred items are all Should-level code fixes of US-GEN-03 (CFW0001, 0003, 0006, 0007, 0009, 0015, 0017) and the argument conversions of CFW0018. The SDK's own build diagnostics (CFW2xxx, e.g. CFW2014 test-hooks build refused for deployment) are separate from §9.4.
