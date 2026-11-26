// S10 Worker: stateless `fetch` and a Durable Object (`Host`, RPC + fetch) that both call the same .NET host.
import { DurableObject } from "cloudflare:workers";
import buildInfo from "./build-info.generated.mjs";
import { isolate, run, trace, setPollMs, setKickMs, hostConfig, lockState, setLockConfig, CfwError, lockSummary, incidents, runtimeState, forceRecycle } from "./host.mjs";

// Identity of the isolate that produced a response (round 3, C2 attribution): module-scope id, requests handled so far, cold flag, runtime state, age.
let handled = 0;
let firstHandled = false;
const s10Headers = () => ({
  "X-S10-Isolate": isolate.id,
  "X-S10-N": String(handled),
  "X-S10-Cold": firstHandled ? "0" : "1",
  "X-S10-State": runtimeState(),
  "X-S10-Age": String(Date.now() - isolate.startedAt),
});
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj) + "\n", { status, headers: { "content-type": "application/json", ...s10Headers(), ...headers } });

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

/** One managed call. kind: async (Task.Delay + JS promise), fetch (C# awaits a host fetch), stuck (C# awaits a JS promise that never settles), sync (Hello.Greet). */
async function invoke(env, ctxLike, kind, ms, prefix, b, extra = {}) {
  arrive(b);
  const id = nextId(prefix);
  const isAsync = kind !== "sync";
  const t0 = Date.now();
  const info = {};
  const result = await run({
    mode: env.MODE,
    traceOn: env.TRACE,
    ctxLike,
    id,
    isAsync,
    signal: extra.signal,
    cfg: extra.cfg,
    info,
    recycle: env.RECYCLE === "1",
    schedFallback: env.SCHEDFB !== "0",
    zombie: extra.zombie,
    call: (exports) => {
      if (kind === "async") return exports.Interop.GreetAsync(id, ms);
      if (kind === "fetch") return exports.Interop.CallFetch(hostConfig.fetchUrl);
      if (kind === "stuck") return exports.Interop.CallAsyncImport(-1);
      return exports.Hello.Greet(id);
    },
  });
  return { ok: true, req: id, kind, isolate: isolate.id, mode: env.MODE, result: String(result).slice(0, 48), serverMs: Date.now() - t0, arrived: b ? arrivals.get(b) : undefined, ...info, ...(extra.ls ? { ls: lockSummary() } : {}) };
}

function info(env) {
  return {
    isolate: isolate.id,
    mode: env.MODE,
    requests: isolate.requests,
    asyncCalls: isolate.asyncCalls,
    failedCalls: isolate.failedCalls,
    initMs: isolate.initMs ?? null,
    trace: trace.on,
    traceEvents: trace.events.length,
    delayIo: hostConfig.delayIo,
    build: buildInfo,
    summary: lockSummary(),
    managed: { active: isolate.active, maxActive: isolate.maxActive, reentries: isolate.reentries },
    stallMs: hostConfig.stallMs,
    lock: { held: lockState.held, queue: lockState.queue.length, suspect: lockState.suspect, stats: lockState.stats },
  };
}

/** Maps a failure to the HTTP answer: CfwError (also after an RPC boundary, where only the message survives) -> 503 + X-CFW-Reason. */
function failure(e, env) {
  const msg = String(e?.message ?? e);
  const m = e instanceof CfwError ? [null, e.reason] : /CFW:([a-z-]+):/.exec(msg);
  if (m) return json({ ok: false, error: msg.slice(0, 300), isolate: isolate.id, mode: env.MODE }, 503, { "X-CFW-Reason": m[1], "Retry-After": "1" });
  return json({ ok: false, error: msg.slice(0, 300), isolate: isolate.id, mode: env.MODE }, 500);
}

const lockCfgFrom = (q) => ({
  lockTimeoutMs: q.has("lt") ? Number(q.get("lt")) : undefined,
  holdTimeoutMs: q.has("ht") ? Number(q.get("ht")) : undefined,
  staleMs: q.has("stale") ? Number(q.get("stale")) : undefined,
  overdueMs: q.has("overdue") ? Number(q.get("overdue")) : undefined,
  holderStaleMs: q.has("hstale") ? Number(q.get("hstale")) : undefined,
  drainGraceMs: q.has("grace") ? Number(q.get("grace")) : undefined,
  orphanMode: q.get("om") ?? undefined,
});

// /x/await experiment (no .NET): why are overlapping requests that await a managed task cancelled, while requests that await a shared init promise are not?
const xShared = new Map(); // burst id -> { promise | resolvers }
async function xAwait(q) {
  const b = q.get("b") ?? "x";
  const ms = Number(q.get("ms") ?? 100);
  const kind = q.get("kind") ?? "foreign";
  let st = xShared.get(b);
  if (kind === "foreign") {
    // The first request creates the promise and owns the timer; the others await that same (foreign) promise: no pending work of their own.
    if (!st) {
      st = { promise: new Promise((resolve) => setTimeout(resolve, ms)), first: true };
      xShared.set(b, st);
      await st.promise;
      return { kind, role: "creator" };
    }
    await st.promise;
    return { kind, role: "waiter" };
  }
  if (kind === "local") {
    // Every request awaits a promise created in its OWN context; the first request's timer resolves all of them from its context.
    const creator = !st;
    if (creator) {
      st = { resolvers: [] };
      xShared.set(b, st);
      setTimeout(() => st.resolvers.forEach((r) => r()), ms);
    }
    await new Promise((resolve) => st.resolvers.push(resolve));
    return { kind, role: creator ? "creator" : "waiter" };
  }
  throw new Error(`unknown kind ${kind}`);
}

async function handle(request, env, ctxLike, prefix) {
  const url = new URL(request.url);
  const q = url.searchParams;
  if (q.has("poll")) setPollMs(Number(q.get("poll")));
  if (q.has("kick")) setKickMs(Number(q.get("kick")));
  const extra = { signal: request.signal, cfg: lockCfgFrom(q), zombie: q.get("zombie") === "1", ls: q.get("ls") === "1" };
  handled++;
  const cold = !firstHandled;
  firstHandled = true;
  // Correlation for Workers Logs (round 3, C2): one log line per request that carries a `rid`, written when the handler starts.
  if (q.has("rid")) console.log(JSON.stringify({ s10: "req", rid: q.get("rid"), isolate: isolate.id, n: handled, cold, state: runtimeState(), path: url.pathname }));
  const b = q.get("b");
  const ms = Number(q.get("ms") ?? 100);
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
      case "/summary":
        return json({ isolate: isolate.id, summary: lockSummary() });
      case "/config": {
        // Per-isolate test switches: what hostDelay does after a Task.Delay (io=timer|fetch), the fetch URL, lock timeouts.
        if (q.has("io")) hostConfig.delayIo = q.get("io");
        if (q.has("url")) hostConfig.fetchUrl = q.get("url");
        if (q.has("stall")) hostConfig.stallMs = Number(q.get("stall"));
        if (q.has("simrefuse")) hostConfig.simRefuse = Number(q.get("simrefuse"));
        if (q.has("simother")) hostConfig.simOther = Number(q.get("simother"));
        if (q.has("simexit")) hostConfig.simExit = q.get("simexit") === "1";
        setLockConfig(lockCfgFrom(q));
        return json(info(env));
      }
      case "/async":
        return json(await invoke(env, ctxLike, "async", ms, prefix, b, extra));
      case "/fetch":
        return json(await invoke(env, ctxLike, "fetch", ms, prefix, b, extra));
      case "/stuck": {
        if (q.get("stream") !== "1") return json(await invoke(env, ctxLike, "stuck", ms, prefix, b, extra));
        // Streaming variant: the headers (with the isolate id) leave at once, the body only when the call ends (it never does): the client sees WHICH isolate holds
        // the stuck call even though the call never completes.
        const { readable, writable } = new TransformStream();
        const w = writable.getWriter();
        const enc = new TextEncoder();
        ctxLike.waitUntil(
          (async () => {
            try {
              await w.write(enc.encode(JSON.stringify(await invoke(env, ctxLike, "stuck", ms, prefix, b, extra)) + "\n"));
            } catch (e) {
              await w.write(enc.encode(JSON.stringify({ ok: false, error: String(e?.message ?? e).slice(0, 200) }) + "\n")).catch(() => {});
            } finally {
              await w.close().catch(() => {});
            }
          })(),
        );
        return new Response(readable, { headers: { "content-type": "application/json", ...s10Headers(), "X-S10-Stuck": "1" } });
      }
      case "/recycle": {
        // C2 control (b): the S8 recycle without any stuck holder.
        const out = json({ ok: true, recycling: true, isolate: isolate.id });
        forceRecycle(ctxLike);
        return out;
      }
      case "/incidents":
        return json({ isolate: isolate.id, mode: env.MODE, summary: lockSummary(), incidents });
      case "/sync":
        return json(await invoke(env, ctxLike, "sync", 0, prefix, b, extra));
      case "/both": {
        // Diagnostic probe: sync call, then an async call raced against a 3 s timer (the timer keeps the request alive, so a hung continuation
        // shows up as `timeout` instead of the runtime's cancellation). Always answers 200 with the isolate id.
        const out = { isolate: isolate.id, mode: env.MODE };
        try {
          await invoke(env, ctxLike, "sync", 0, prefix, b, extra);
          out.sync = "ok";
        } catch (e) {
          out.sync = `error: ${String(e?.message ?? e).slice(0, 80)}`;
        }
        try {
          const call = invoke(env, ctxLike, "async", ms, prefix, b, extra);
          let t;
          const timeout = new Promise((resolve) => (t = setTimeout(() => resolve("timeout"), 3000)));
          const r = await Promise.race([call.then(() => "ok"), timeout]);
          clearTimeout(t);
          out.async = r;
          call.catch(() => {});
        } catch (e) {
          out.async = `error: ${String(e?.message ?? e).slice(0, 80)}`;
        }
        return json(out);
      }
      case "/js": {
        // Control: JS timer only, no managed call.
        await new Promise((r) => setTimeout(r, ms));
        return json({ ok: true, isolate: isolate.id, mode: env.MODE });
      }
      case "/x/await":
        arrive(b);
        {
          const r = await xAwait(q); // read the arrival counter AFTER the wait: it counts the whole burst
          return json({ ok: true, isolate: isolate.id, arrived: b ? arrivals.get(b) : undefined, ...r });
        }
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    return failure(e, env);
  }
}

export class Host extends DurableObject {
  /** RPC entry: a managed call inside the DO (kind: async | sync | fetch | stuck). */
  async rpc(kind, ms, b, cfg) {
    return await invoke(this.env, this.ctx, kind, ms, "d", b, { cfg });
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
          const ms = Number(q.get("ms") ?? 100);
          const cfg = lockCfgFrom(q);
          if (["async", "sync", "fetch", "stuck"].includes(route)) return json(await stub.rpc(route, ms, q.get("b"), cfg));
          if (route === "info") return json(await stub.rpcInfo());
          if (route === "trace") return json(await stub.rpcTrace());
        }
        return await stub.fetch(new Request(`https://do/${route}${url.search}`, { signal: request.signal }));
      } catch (e) {
        const r = failure(e, env);
        if (r.status === 503) return r;
        return json({ ok: false, error: String(e?.message ?? e).slice(0, 300), via: q.get("via") ?? "fetch", doError: true }, 500);
      }
    }
    return handle(request, env, ctx, "w");
  },
};
