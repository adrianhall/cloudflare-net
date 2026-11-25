// S10 Worker: stateless `fetch` and a Durable Object (`Host`, RPC + fetch) that both call the same .NET host.
import { DurableObject } from "cloudflare:workers";
import { isolate, run, trace, setPollMs, setKickMs } from "./host.mjs";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj) + "\n", { status, headers: { "content-type": "application/json" } });

let seq = 0;
// Per-isolate arrival counter per burst id (`?b=`), counted synchronously on arrival: a response reporting arrived == K proves all K landed on this isolate.
const arrivals = new Map();
function arrive(b) {
  if (!b) return 0;
  if (arrivals.size > 500) arrivals.delete(arrivals.keys().next().value);
  const n = (arrivals.get(b) ?? 0) + 1;
  arrivals.set(b, n);
  return n;
}
const nextId = (prefix) => `${prefix}${++seq}`;

/** One managed call. kind: async (Task.Delay + JS promise), sync (Hello.Greet), mixed handled by the client. */
async function invoke(env, ctxLike, kind, ms, prefix, b) {
  arrive(b);
  const id = nextId(prefix);
  const isAsync = kind === "async";
  const t0 = Date.now();
  const result = await run({
    mode: env.MODE,
    traceOn: env.TRACE,
    ctxLike,
    id,
    isAsync,
    call: (exports) => (isAsync ? exports.Interop.GreetAsync(id, ms) : exports.Hello.Greet(id)),
  });
  return { ok: true, req: id, kind, isolate: isolate.id, mode: env.MODE, result: String(result).slice(0, 48), inFlightMax: isolate.maxInFlight, serverMs: Date.now() - t0, arrived: b ? arrivals.get(b) : undefined };
}

function info(env) {
  return { isolate: isolate.id, mode: env.MODE, requests: isolate.requests, maxInFlight: isolate.maxInFlight, asyncCalls: isolate.asyncCalls, failedCalls: isolate.failedCalls, initMs: isolate.initMs ?? null, trace: trace.on, traceEvents: trace.events.length };
}

async function handle(request, env, ctxLike, prefix) {
  const url = new URL(request.url);
  const q = url.searchParams;
  if (q.has("poll")) setPollMs(Number(q.get("poll")));
  if (q.has("kick")) setKickMs(Number(q.get("kick")));
  try {
    switch (url.pathname) {
      case "/info":
        return json(info(env));
      case "/trace": {
        const out = { ...info(env), dropped: trace.dropped, events: trace.events };
        if (q.get("clear") === "1") {
          trace.events = [];
          trace.dropped = 0;
          trace.seq = 0;
        }
        return json(out);
      }
      case "/async":
        return json(await invoke(env, ctxLike, "async", Number(q.get("ms") ?? 100), prefix, q.get("b")));
      case "/sync":
        return json(await invoke(env, ctxLike, "sync", 0, prefix, q.get("b")));
      case "/js": {
        // Control: JS timer only, no managed call.
        await new Promise((r) => setTimeout(r, Number(q.get("ms") ?? 100)));
        return json({ ok: true, isolate: isolate.id, mode: env.MODE });
      }
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    isolate.failedCalls += 0;
    return json({ ok: false, error: String(e?.message ?? e).slice(0, 300), isolate: isolate.id, mode: env.MODE }, 500);
  }
}

export class Host extends DurableObject {
  /** RPC entry: async managed call inside the DO. */
  async rpcAsync(ms, b) {
    return await invoke(this.env, this.ctx, "async", ms, "d", b);
  }
  async rpcSync(b) {
    return await invoke(this.env, this.ctx, "sync", 0, "d", b);
  }
  rpcInfo() {
    return info(this.env);
  }
  rpcTrace() {
    return { ...info(this.env), dropped: trace.dropped, events: trace.events };
  }
  async fetch(request) {
    return handle(request, this.env, this.ctx, "f");
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // /do/<name>/<route>?via=rpc|fetch routes into the named Durable Object (one name = one isolate).
    const m = url.pathname.match(/^\/do\/([^/]+)\/(.*)$/);
    if (m) {
      const stub = env.HOST.get(env.HOST.idFromName(decodeURIComponent(m[1])));
      const route = m[2];
      const q = url.searchParams;
      try {
        if (q.get("via") === "rpc") {
          if (route === "async") return json(await stub.rpcAsync(Number(q.get("ms") ?? 100), q.get("b")));
          if (route === "sync") return json(await stub.rpcSync(q.get("b")));
          if (route === "info") return json(await stub.rpcInfo());
          if (route === "trace") return json(await stub.rpcTrace());
        }
        return await stub.fetch(new Request(`https://do/${route}${url.search}`));
      } catch (e) {
        return json({ ok: false, error: String(e?.message ?? e).slice(0, 300), via: q.get("via") ?? "fetch", doError: true }, 500);
      }
    }
    return handle(request, env, ctx, "w");
  },
};
