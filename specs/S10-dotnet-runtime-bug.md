# Draft bug report for dotnet/runtime: browser-wasm runtime arms one native timer for all managed timers, which breaks hosts whose timers are bound to a request context

> **Draft prepared by spike S10 (`spikes/S10/`, `specs/spike-s10-result.md`). Not filed.** The user files it. Evidence is from S10's own runs; items marked *researcher-sourced* come from a literature search and were not re-verified by the spike. Contains no account ids, host names or local paths.

**Suggested label: `area-System.Runtime.InteropServices.JavaScript`** (the browser-wasm JS interop and its `dotnet.js` loader/runtime). The scheduling code sits in the Mono browser runtime (`src/mono/browser/runtime`); if triage prefers an architecture label, `arch-wasm` / `os-browser` fit too. I chose the JS-interop area because the ask is about the JS host contract.

## Summary

The Mono browser-wasm runtime schedules managed timers through **one** native JS timer (`mono_wasm_schedule_timer`) and managed background work through **one** zero-delay flag (`schedule_background_job`). All managed timers of all concurrent callers are multiplexed over them. That is fine in a browser. In a JS host where timers belong to a **request context** that can end (Cloudflare Workers, workerd) it fails when two host calls overlap:

1. The timer is armed from the context of the first call; the second call arms nothing, so its context has no pending work and is cancelled by the host as "hung" while it awaits the managed `Task`.
2. When the first call's context ends first, its pending native timeout is cancelled with it and Mono's "already scheduled" state is never reset; the other calls hang for the isolate's life.
3. When Mono arms a background job from a continuation that belongs to no context, the host's `setTimeout` throws, and Mono does not recover (every later async continuation hangs).

We work around it in the host (a lock per isolate that serialises async managed calls, plus a patch of `Module.safeSetTimeout`). A runtime-level fix (per-callback timers, or a documented host hook that owns scheduling) would remove the need.

## Environment

| Item | Value |
|---|---|
| .NET SDK / runtime pack | 11.0.100 / `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` 11.0.0; Emscripten 6.0.2 pack; workloads `wasm-tools`, `wasm-experimental` |
| Project | `Microsoft.NET.Sdk.WebAssembly`, `net11.0`, `RuntimeIdentifier=browser-wasm`, `UseMonoRuntime=true`, `WasmEnableThreads=false`, `BlazorWebAssemblyJiterpreter=false`, invariant globalization, `PublishTrimmed` |
| Loader | the `dotnet.js` / `dotnet.runtime.js` / `dotnet.native.js` of that pack (the loader has no separate version string; staged with minimal patches to avoid runtime code generation) |
| Host | a JS host that is not a browser: Cloudflare Workers (workerd 1.20261123.1 local, and deployed). Single-threaded, no Node APIs |

## Minimal reproduction

C#:

```csharp
using System.Runtime.InteropServices.JavaScript;

public static partial class Interop
{
    [JSExport]
    public static async Task<string> DelayAsync(int ms)
    {
        await Task.Delay(ms);          // one managed timer per call
        return "done";
    }
}
```

JS host (one isolate, two overlapping requests; `exports` from `getAssemblyExports`):

```js
// request A and request B arrive 1 ms apart; each awaits its own call
export default {
  async fetch(request) {
    const r = await exports.Interop.DelayAsync(200);   // same call in both requests
    return new Response(r);
  },
};
```

Send two requests that overlap. Observed: one succeeds after about 200 ms; the other is cancelled by the host after 4 to 8 ms ("the request had hung"). With K = 2, 4, 8, 16 overlapping calls exactly one succeeds. Sequential calls always succeed; overlapping calls that only make **synchronous** managed calls always succeed.

## Evidence that there is one native timer

`spikes/S10/results/trace-pump-k3.txt` (three overlapping `Task.Delay(200)` calls, host hook on `Module.safeSetTimeout` recording every call Mono makes and the request that was current):

```
call w2; sched timer 200 ms by w2        <- the ONLY native timer, armed in w2's context
call w3                                  <- Mono arms nothing: its managed queue already has a due-earlier-or-equal timer
call w4                                  <- same
state+8ms: w2 owns 1 Mono timeout; w3 0, w4 0
(client) w3 and w4: cancelled by the host after 5 ms
(+200 ms) fire timer owner=w2; settle w2 ok
```

Why (in `dotnet.runtime.js`, minified): the timer is `mono_wasm_schedule_timer` which clears the previous handle and arms **one** `Module.safeSetTimeout(mono_wasm_schedule_timer_tick, ms)`; the background job is `Sa||(Sa=Module.safeSetTimeout(xa,0))`. Mono only calls `schedule_timer` when the earliest managed due time changes.

Second failure (`results/trace-keepalive-uneven.txt`): delays 20/200/400 ms with every request kept alive by its own timer. The 20 ms call fires the timer, Mono re-arms the one native timer for the next due task **inside that call's context**, the call returns, the host cancels the pending timeout, and the other two calls never complete.

Third failure (deployed, 5 of 5 harvested incidents): after a client disconnected during an awaited managed call, Mono armed a zero-delay background job from a continuation that belongs to no request context (`performance.now()` reads 0 there) and the host's `setTimeout` threw `Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope.` The next call's continuation then never ran (host cancelled the request as hung, `error code: 1101`). Catching that exception in a `Module.safeSetTimeout` wrapper and firing the saved callback later from a live request removed the failure (90 attempts, 0 hangs). **Unverified:** which state is left stranded: `Sa` is only assigned after `safeSetTimeout` returns, so a throw leaves it unset; the stranded flag may be a native one (the symptom is that no further background job is scheduled).

## What we ask

1. **Per-callback timers**, or a way for the runtime to arm timers that are independent of each other, so that a host which cancels timers with the context that armed them does not strand the others.
2. **A documented host hook that owns scheduling** for non-browser JS hosts (for example `Module.scheduleTimer` / `scheduleBackgroundJob` entry points), instead of the current reliance on monkey-patching `Module.safeSetTimeout`.
3. **Recovery when the host's timer call throws**: reset Mono's pending state (or retry on the next call) instead of leaving every later async continuation hanging.
4. Confirmation of the intended support level for hosting `dotnet.js` outside a browser (Workers and other edge runtimes).

## Related (all *researcher-sourced*, not verified by us)

- No `dotnet/runtime` issue or PR was found on the single-timer design, per-callback timers, or hosting `dotnet.js` in Workers/edge runtimes.
- dotnet/runtime#114096 "[browser][coreclr] run finalizers on browser timer" (opened 2025-04-01, closed 2026-03-13) and PR #123629: suggests CoreCLR-on-browser keeps a timer-driven design. Unverified: any API that replaces the scheduler hooks, and the status of the CoreCLR-on-wasm migration.
- cloudflare/workerd#8674 is the host side of the same story (an `IoContext` without a pending event is aborted as hung); see the companion draft `S10-workerd-bug.md`.
