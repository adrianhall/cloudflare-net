# Workflows: what the runtime guarantees and what it cannot see

## Determinism

`RunAsync` is executed again from the start after an eviction while finished steps return their stored results. Code outside `step.*` must give the same answers every time (analyzers CFW0002, CFW0005, CFW0019, CFW0020). Do not await non-step async work across steps: not a `TaskCompletionSource`, a `Channel` or a custom `SynchronizationContext` that another request completes, and not timers or fetches started next to a step call and awaited later. Put such work inside a step or use `step.WaitForEventAsync`.

## The lock while a run waits (DEC-73, IMP-65)

The .NET runtime of an isolate runs one call at a time. While a run waits on a `step.*` call (a sleep can last days) it **releases** that lock, but only if the isolate is *quiescent* after the managed code has yielded: no Mono timer or job is pending and no host import (fetch, D1, KV, queue, Durable Object) is outstanding. Otherwise the run **keeps** the lock while it is parked (and lends it to its own step callbacks); a kept lock blocks other requests until the run goes on, so avoid starting other async work next to a step call that outlives the step.

The check sees only Mono timers and host imports. A run awaiting a `TaskCompletionSource`, a `Channel` or a `SynchronizationContext` that another request completes, alongside its steps, is **invisible** to it: the run may release the lock while that wait is open, and the completion then arrives while someone else holds the lock. Such waits are a determinism error anyway (CFW0002).

## Counters

`parkedWithMono`, `parkedWithImports` (a release with work pending) and `armedWhileReleased` (managed work that can only be a released run's, see IMP-67) must stay 0; the workerd tests assert it. `wfKept`, `keptWithMono`, `keptWithImports` count the parks that kept the lock.
