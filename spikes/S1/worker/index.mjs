// Import order matters: prelude (audit shim / process mask) must be evaluated before the .NET loader modules.
import { audit, setPhase, snapshotEnv } from "./prelude.mjs";
import { ensureRuntime, timing, leak } from "./host.mjs";
import variant from "./variant.generated.mjs";

const moduleEnv = snapshotEnv("module-end");
setPhase("idle"); // module evaluation finished; calls after this are outside global scope

const text = (body, status = 200) =>
  new Response(body + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const json = (obj) => new Response(JSON.stringify(obj, null, 2) + "\n", { headers: { "content-type": "application/json" } });

let requestCount = 0;

export default {
  async fetch(request, env, ctx) {
    setPhase("request");
    const t0 = performance.now();
    const wasFirst = requestCount++ === 0;
    const url = new URL(request.url);
    try {
      // Routes that must work even when runtime init fails (eager/partial experiments).
      if (url.pathname === "/_early") {
        return json({ variant: variant.variant, moduleEnv, timing, counts: audit.counts, errors: audit.errors, moduleScope: audit.moduleScope, firstCalls: audit.calls.slice(0, 40) });
      }
      const { exports } = await ensureRuntime();
      const path = url.pathname;
      const q = url.searchParams;

      if (request.method === "GET" && path === "/") {
        return text(exports.Hello.Greet(q.get("name") ?? "workerd"));
      }

      if (path === "/_diag") {
        return json({
          variant: variant.variant,
          requestNumber: requestCount,
          firstRequest: wasFirst,
          initMs: timing.initMs,
          handlerMs: Number((performance.now() - t0).toFixed(3)),
          moduleEnv,
          requestEnv: snapshotEnv("request"),
          timing,
          modulePerfNowAtLoad: audit.moduleScope,
        });
      }

      if (path === "/audit") {
        return json({ variant: variant.variant, counts: audit.counts, errors: audit.errors, moduleScope: audit.moduleScope, calls: audit.calls });
      }

      if (path.startsWith("/leak/")) {
        leak.requests++;
        const L = exports.Leak;
        if (path === "/leak/churn") {
          const n = Number(q.get("n") ?? 50);
          const dispose = q.get("dispose") === "1";
          L.Churn(n, dispose);
          return text("ok");
        }
        if (path === "/leak/gc") L.CollectNow();
        if (path === "/leak/stats" || path === "/leak/gc") {
          const mod = (await ensureRuntime()).api.Module;
          return json({
            isolateId: leak.isolateId,
            requestsToThisIsolate: leak.requests,
            linearMemoryBytes: mod.HEAPU8.byteLength,
            managed: JSON.parse(L.Stats()),
            host: { created: leak.created, finalized: leak.finalized, callbacksInvoked: leak.callbacksInvoked },
          });
        }
      }

      if (path.startsWith("/interop/")) {
        const I = exports.Interop;
        switch (path) {
          case "/interop/async-export": // JS awaits a C# Task<string>
            return text(await I.GreetAsync(q.get("name") ?? "workerd", Number(q.get("ms") ?? 20)));
          case "/interop/sync-import": // C# calls a sync JS function
            return text(I.CallSyncImport(q.get("text") ?? "hello"));
          case "/interop/async-import": // C# awaits a JS Promise (setTimeout)
            return text(await I.CallAsyncImport(Number(q.get("ms") ?? 30)));
          case "/interop/fetch": // C# awaits a host fetch() of a public URL
            return text(await I.CallFetch(q.get("url") ?? "https://cloudflare.com/cdn-cgi/trace"));
          case "/interop/bytes": {
            const input = new TextEncoder().encode(q.get("data") ?? "hello bytes");
            const xored = I.Xor(input, 0x2a);
            const back = I.Xor(xored, 0x2a);
            const same = new TextDecoder().decode(back) === new TextDecoder().decode(input);
            return text([
              `input   ${input.length} bytes: [${[...input]}]`,
              `xor 0x2a (C# byte[] out): [${[...xored]}] type=${xored.constructor.name}`,
              `xor again == input: ${same}`,
              I.BytesRoundTrip(input),
            ].join("\n"));
          }
        }
      }
      return text("Not found", 404);
    } catch (e) {
      return text(`ERROR ${String(e?.stack ?? e).slice(0, 1500)}`, 500);
    } finally {
      // Mono schedules zero-delay timeouts (background exec / timer ticks) that are often still pending when the
      // handler returns. workerd cancels timers still pending when the request ends, which strands the runtime's
      // "already scheduled" flags and hangs every later async continuation. Keep the request context alive a few
      // ms after the handler so those timeouts fire. No runtime patch is needed: a patch of the runtime's own
      // pending-timeout guard was tried and removed (specs/spike-s1-result.md §4a).
      ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 0)));
    }
  },
};
