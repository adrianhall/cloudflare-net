# Draft bug report for cloudflare/workerd: request cancelled as "hung" when its only await is a promise created in its own context

> **Draft prepared by spike S10 (`spikes/S10/`, `specs/spike-s10-result.md`). Not filed.** The user files it. Evidence numbers are from S10's own runs; links marked *researcher-sourced* come from a literature search and were not re-verified by the spike. Contains no account ids, host names or local paths.

## Summary

When several requests run in one isolate, a request whose only pending work is an `await` on a promise **created in its own request context**, and which is resolved later from **another request's** timer callback, is cancelled by the runtime a few milliseconds after it starts ("Worker's code had hung"). A request that awaits **one shared promise created by another request** (same timer, same resolve call) is **not** cancelled. Durable Object events are not cancelled in either variant. The difference is observable with plain JavaScript, no WebAssembly and no .NET.

This matters for any library that multiplexes work for several requests over one timer or one event loop (we hit it with the .NET `dotnet.js` runtime, which arms **one** native timer per isolate for all managed timers, see the companion draft `S10-dotnet-runtime-bug.md`).

I could not find documentation of the rule (the cross-request I/O page and the timer note in the web-standards page cover other cases). The likely mechanism is the "no `PendingEvent` in the `IoContext` triggers `abortFromHang()`" behaviour described in workerd #8674 (*researcher-sourced, unverified by us*).

## Environment

| Item | Value |
|---|---|
| workerd | `workerd@1.20261123.1` (npm package, bundled by Wrangler 4.168.0 / `cf` 1.0.0-rc.5), macOS arm64, local `cf dev` |
| Deployed runtime | Cloudflare Workers, runs on 2026-11-25 and 2026-11-26 (runtime version not observable from the Worker) |
| Compatibility | date `2026-11-17`, flags `no_nodejs_compat`, `no_nodejs_compat_v2` |
| Worker kind | stateless `fetch` handler; the same code in a Durable Object class |

## Minimal reproduction (pure JavaScript)

```js
// index.mjs: one module, one route /x/await?kind=foreign|local&b=<burst id>&ms=150
const shared = new Map(); // burst id -> state, module scope (one isolate)

export default {
  async fetch(request) {
    const q = new URL(request.url).searchParams;
    const b = q.get("b");
    const ms = Number(q.get("ms") ?? 150);
    let st = shared.get(b);

    if (q.get("kind") === "foreign") {
      // The first request creates the promise and owns the timer; later requests await that SAME promise.
      if (!st) {
        st = { promise: new Promise((resolve) => setTimeout(resolve, ms)) };
        shared.set(b, st);
        await st.promise;
        return new Response("creator");
      }
      await st.promise;
      return new Response("waiter");
    }

    // "local": every request awaits a promise created in ITS OWN context;
    // the first request's timer resolves all of them from the first request's context.
    const creator = !st;
    if (creator) {
      st = { resolvers: [] };
      shared.set(b, st);
      setTimeout(() => st.resolvers.forEach((r) => r()), ms);
    }
    await new Promise((resolve) => st.resolvers.push(resolve));
    return new Response(creator ? "creator" : "waiter");
  },
};
```

Driver: send 4 concurrent requests with the same `b`, the first at once and the others 3 ms later; repeat with a new `b` per burst; count 200s per role.

```sh
# once per variant (kind=foreign, then kind=local); replace $BASE
B=$RANDOM
for i in 0 1 2 3; do
  ( sleep $(echo "$i*0.003" | bc); curl -s -o /dev/null -w "%{http_code}\n" "$BASE/x/await?kind=local&ms=150&b=$B" ) &
done; wait
```

## Observed

K = 4 concurrent requests per burst, delays 3 ms apart. "creator" = the request that owns the timer; "waiter" = the other three.

| Variant | What a waiter awaits | Local workerd 1.20261123.1 | Deployed stateless Worker (all 4 proven on one isolate by a per-isolate arrival counter) | Deployed Durable Object (fresh name per burst) |
|---|---|---|---|---|
| `foreign` | the creator's promise | 40/40 OK (10 bursts); hot loop 1600/1600 (400 bursts) | **112/112 waiters OK** (+48 creators) | 60/60 |
| `local` | a promise created in its own context | creators 10/10, **waiters 0/30**; hot loop waiters 0/1200 | creators 46, **waiters 0/114** | **60/60** (waiters 45/45) |

"Hot loop" = 400 bursts in a row, to make V8 tier the handler up (relevant to workerd #8228, *researcher-sourced*: promises allocated in optimised code lacking a context tag); the first 30 and the last 100 bursts gave identical results.

Exact text of the failure, local: `Error: The Workers runtime canceled this request because it detected that your Worker's code had hung and would never generate a response. Refer to: https://developers.cloudflare.com/workers/observability/errors/`, HTTP 500 after 4 to 8 ms, while the creator request is still running (it succeeds after `ms`). Deployed, the client sees `error code: 1101`; Workers Logs for the same kind of failure (observed on the .NET variant of the test, where the failing requests are the ones waiting behind a stuck call) show `outcome: "exception"`, response status 500, the message above, CPU 12 to 18 ms, wall about 2.9 s. I did not capture the Workers Logs event for the pure-JS deployed `local` failures (only the HTTP status).

## What differs between the two variants

Both variants have the same number of pending timers in the isolate (one, owned by the creator's context) and the waiters in both variants have **no pending timer, no I/O and no `waitUntil` of their own**. They differ only in who created the promise a waiter awaits. A waiter that awaits the creator's promise survives; a waiter that awaits its own promise (resolved from the creator's timer callback) is cancelled almost immediately.

A further observation that may be related: a promise continuation that runs after its request's context has ended executes with no request context (`performance.now()` reads 0) and `setTimeout` called there throws `Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope.` We saw this in a deployed Worker after a client disconnected during an awaited call (the .NET runtime then armed a timeout from such a continuation and failed; 5 of 5 harvested incidents). Whether this is the intended behaviour for continuations of ended requests, or the mis-tagged-promise case of #8228, is a question for the maintainers.

## Durable Object contrast

In a Durable Object class the same two routes, driven through `stub.fetch`, never cancel a waiter (60/60 in both variants), and DO RPC/`fetch` handlers that await managed (.NET) timers interleave without failure (1200 bursts local, 1200 deployed, K = 2 to 16). This is the opposite of the stateless Worker. workerd #7517 (*researcher-sourced*: an idle DO's promise settled during another request is put on the DO's delete queue and the DO is aborted) looks like a DO-side counter-example; we did not reproduce it and it is why our SDK proposal locks DOs too.

## Questions

1. Is "a request that has no pending event of its own and awaits a promise it created itself, resolved by another request's callback, is cancelled as hung" the intended rule, and is the foreign-promise exemption intended? (workerd #8674 describes the hang detector; the docs have no page on it.)
2. Is there a supported way for an application to keep such a request alive without creating a dummy timer per request (an API, or a documented pattern)?
3. What is the intended behaviour of a continuation that resumes after its request ended: dropped, run in global scope (where `setTimeout` throws), or run in the context of another request?
4. What are the Durable Object guarantees here (are DO events never hang-cancelled while a caller holds the call open)?

## Links

- cloudflare/workerd#8674 (open): `IoContext` without a `PendingEvent` triggers `abortFromHang()` (*researcher-sourced*).
- cloudflare/workerd#7517 (open): idle DO promise settled during another request, DO aborted (*researcher-sourced*).
- cloudflare/workerd#8228 (closed 2026-11-24): promises allocated in optimised code lack a context tag (*researcher-sourced*; the local workerd above was built the day before the close, 2026-11-23, so it probably predates the fix; the hot-loop run above shows no change).
- Related, *researcher-sourced*: #6925, #7312, PR #8938 (hang detection for stream deadlocks).
- Docs: https://developers.cloudflare.com/workers/observability/errors/ and https://developers.cloudflare.com/workers/runtime-apis/web-standards/ (timers only inside the request context).
