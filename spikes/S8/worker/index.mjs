// S8 Worker + Durable Object: allocation scenarios and memory stats over one .NET runtime per isolate.
//
//   GET /                         smoke check
//   GET /stats                    linear memory, managed heap, GC counts, GC.GetGCMemoryInfo, MONO_GC_PARAMS readback
//   GET /alloc?kind=&n=&size=&retain=&bucket=   allocation scenario (kind: small|large|step|d1|text); retained data stays in `bucket`
//   GET /suicide?mb=600           JS-only: allocate and touch `mb` MiB of JS memory (forces the platform to replace the isolate)
//   GET /hostlog                  last console lines the runtime wrote (Mono warnings, abort text); needs no live runtime
//   GET /release?bucket=          drop a retained bucket (no GC)
//   GET /collect[?finalize=1]     full GC
//   GET /strict-alloc?...         like /alloc but a managed OutOfMemoryException (or a runtime abort) becomes HTTP 500 with a text body
//   GET /do/<name>/abort          the DO calls ctx.abort() (instance reset); `autoabort=1` on any DO route aborts when the runtime is dead
//   GET /do/<name>/<route>?...    the same routes inside the Durable Object instance <name>
//   `gc=<MONO_GC_PARAMS>` on any request counts only when it is the one that starts the runtime (init-time input).
// Every JSON response carries isolateId and the isolate's request counter. Requests must be sequential per isolate
// (S10 is investigating overlapping async .NET invocations; nothing here is async on the .NET side).
import { DurableObject } from "cloudflare:workers";
import { ensureRuntime, linearMemoryBytes, isolateId, counters, init, variant, consoleTail, consoleHead, resetRuntime } from "./host.mjs";

const json = (obj, status = 200) => new Response(JSON.stringify(obj) + "\n", { status, headers: { "content-type": "application/json" } });

/** Durable Object instances that have been constructed in this isolate (module scope = per isolate). */
const doInstances = [];

async function handle(path, q, who) {
  if (path === "/suicide") {
    // Recovery experiment for a poisoned isolate (dead .NET runtime that cannot be restarted): burn JS memory until the
    // platform replaces the isolate. Touches every page so the memory is real.
    const hold = [];
    for (let i = 0; i < Number(q.get("mb") ?? 600); i++) hold.push(new Uint8Array(1048576).fill(i & 255));
    return { status: 200, body: { survived: hold.length } };
  }
  if (path === "/hostlog") return { status: 200, body: { isolateId, consoleHead, consoleTail: consoleTail.slice(-8) } }; // works without a live runtime
  if (path === "/reinit") {
    // Recovery experiment: drop the (dead) runtime and start a new one in the same isolate.
    resetRuntime();
    const t0 = Date.now();
    const { api: a2, exports: e2 } = await ensureRuntime(q.get("gc") ?? undefined);
    return { status: 200, body: { isolateId, reinitMs: Date.now() - t0, initCount: init.initCount, linearBytes: linearMemoryBytes(a2), managed: JSON.parse(e2.Stress.Stats()) } };
  }
  const { api, exports } = await ensureRuntime(q.get("gc") ?? undefined);
  const S = exports.Stress;
  const bucket = q.get("bucket") ?? who.bucket;
  const linear = () => linearMemoryBytes(api);
  const base = () => ({ isolateId, isolateRequests: counters.requests, who: who.label, linearBytes: linear() });
  switch (path) {
    case "/stats":
      return { status: 200, body: { ...base(), variant: variant.variant, gcRequested: init.gcRequested, gcApplied: init.gcApplied, doInstancesInIsolate: doInstances.slice(), managed: JSON.parse(S.Stats()) } };
    case "/alloc":
    case "/strict-alloc": {
      const lin0 = linear();
      const r = JSON.parse(S.Alloc(q.get("kind") ?? "small", Number(q.get("n") ?? 1), Number(q.get("size") ?? 100), q.get("retain") === "1", bucket));
      const body = { ...base(), linearBefore: lin0, ...r };
      if (path === "/strict-alloc" && r.errorType) return { status: 500, body: `managed ${r.errorType}: ${r.error} (linear ${lin0} -> ${linear()})\n`, text: true };
      return { status: 200, body };
    }
    case "/release":
      return { status: 200, body: { ...base(), released: S.Release(bucket) } };
    case "/collect":
      return { status: 200, body: { ...base(), ...JSON.parse(S.Collect(q.get("finalize") === "1")) } };
    default:
      return { status: 404, body: { error: "not found", path } };
  }
}

/** Runs `handle` and turns any failure (including a wasm abort surfacing as a JS exception) into a 500 with the text. */
async function safeHandle(path, q, who) {
  try {
    return await handle(path, q, who);
  } catch (e) {
    return { status: 500, body: `host caught ${e?.constructor?.name ?? "Error"}: ${String(e?.message ?? e).slice(0, 400)}\n`, text: true };
  }
}

// x-isolate lets a client see which isolate answered even when the body is an error text.
const respond = (r) => {
  const res = r.text ? new Response(r.body, { status: r.status, headers: { "content-type": "text/plain" } }) : json(r.body, r.status);
  res.headers.set("x-isolate", r.isolate ?? isolateId); // the isolate that produced the answer (the DO's, for DO calls)
  res.headers.set("x-worker-isolate", isolateId);
  return res;
};

/** One .NET runtime per isolate: instances that share an isolate share the runtime, the statics and the linear memory. */
export class Stress extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.label = ctx.id.name ?? ctx.id.toString();
    doInstances.push(this.label);
  }

  /**
   * RPC entry: path and query string in, {status, body, text?} out.
   * `/abort` (and `autoabort=1` when the runtime turns out to be dead) calls ctx.abort(): the platform resets the instance
   * (recovery experiment for a dead .NET runtime).
   */
  async call(path, search) {
    counters.requests++;
    const q = new URLSearchParams(search);
    if (path === "/abort") this.ctx.abort("s8: abort requested");
    try {
      const result = { ...(await safeHandle(path, q, { label: `do:${this.label}`, bucket: `do:${this.label}` })), isolate: isolateId };
      if (q.get("autoabort") === "1" && result.text && /ExitStatus|Runtime module already loaded/.test(result.body)) this.ctx.abort("s8: dead .NET runtime");
      return result;
    } finally {
      this.ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 0)));
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("S8 heap and GC stress worker\n"); // harness smoke check
    counters.requests++;
    try {
      const m = /^\/do\/([^/]+)(\/.*)$/.exec(url.pathname);
      if (m) {
        const stub = env.STRESS.get(env.STRESS.idFromName(decodeURIComponent(m[1])));
        try {
          return respond(await stub.call(m[2], url.search));
        } catch (e) {
          // The Durable Object call itself failed (e.g. its isolate was reset for memory): report the exact error.
          return respond({ status: 502, text: true, body: `DO call failed: ${e?.name}: ${e?.message} (remote=${e?.remote} retryable=${e?.retryable} overloaded=${e?.overloaded})\n` });
        }
      }
      return respond(await safeHandle(url.pathname, url.searchParams, { label: "worker", bucket: "worker" }));
    } finally {
      // DEC-65: keep the request context alive so Mono's zero-delay timeouts fire.
      ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 0)));
    }
  },
};
