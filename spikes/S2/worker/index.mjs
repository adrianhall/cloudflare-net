// S2 Worker: three cold-start scenarios over the unchanged S1 host shim.
//   GET /hello?rid=..            (a) stateless: starts .NET in this Worker isolate, returns a C# string
//   GET /do?name=..&rid=..       (b) DO activation: the Worker only forwards; the DO starts its own .NET runtime
//   GET /chain?name=..&rid=..    (c) Worker -> DO chain: the Worker starts .NET (hello) and then calls the DO
//   GET /pump?name=..&pump=..    DO timer-pump verification (S1 proposal 4): n sequential async C# calls on one DO
//   GET /js?rid=.. and /dojs?name=..   controls: the same bundle without starting .NET (Worker, and a plain Durable Object)
//   GET /async?ms=..&wpump=..    Worker-side async C# call (pump verification for the fetch handler)
//   add &mem=1 to /hello, /do or /chain to include memory figures (linear memory, managed heap) in the body
// Every response carries `rid` (the harness correlation id), isolate id and per-isolate request number so the
// harness can prove a request really was the first one in a fresh isolate.
//
// host.mjs / prelude.mjs / variant.generated.mjs are the S1 files, staged next to this file by scripts/build.mjs
// (not edited). dotnet/ is the staged S1-style runtime output.
import { DurableObject } from "cloudflare:workers";
import { ensureRuntime, leak } from "./host.mjs";

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj) + "\n", { status, headers: { "content-type": "application/json" } });

/** Per-isolate counters; module scope is per isolate, so these also show whether an isolate was warm. */
const isolate = { id: leak.isolateId, requests: 0, startedAtRequest: null };

async function memory() {
  const { api, exports } = await ensureRuntime();
  return { linearMemoryBytes: api.Module.HEAPU8.byteLength, managedBytes: exports.Counter.ManagedBytes() };
}

/** Where this isolate runs, as the platform sees it (a subrequest to the public cf.json endpoint). Only called on warm requests. */
async function whereAmI() {
  try {
    const cf = await (await fetch("https://workers.cloudflare.com/cf.json")).json();
    return { colo: cf.colo, country: cf.country, city: cf.city, region: cf.region };
  } catch (e) {
    return { error: String(e?.message ?? e).slice(0, 120) };
  }
}

/** Timer pump variants (S1 §4a). "waituntil" is what S1 does in the fetch handler. */
async function pumpAfter(kind, ctx) {
  if (kind === "waituntil") ctx.waitUntil(new Promise((r) => setTimeout(r, 0)));
  else if (kind === "await") await new Promise((r) => setTimeout(r, 0));
}

/**
 * The Durable Object. One .NET runtime per instance (DEC-41). The constructor is synchronous, so it only
 * starts `blockConcurrencyWhile`; no event is delivered before the runtime is up (DEC-15).
 */
export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.calls = 0;
    this.bootError = null;
    ctx.blockConcurrencyWhile(async () => {
      try {
        await ensureRuntime("do");
      } catch (e) {
        this.bootError = String(e?.stack ?? e).slice(0, 800);
      }
    });
  }

  /** Increments the C# counter. `pump` selects the timer-pump variant for the verification route. */
  async hit(rid, { pump = "none", asyncMs = -1, mem = false, where = false } = {}) {
    isolate.requests++;
    const first = this.calls++ === 0;
    if (this.bootError) throw new Error(this.bootError);
    const { exports } = await ensureRuntime();
    const value = asyncMs >= 0 ? await exports.Counter.IncrementAsync(asyncMs) : exports.Counter.Increment();
    const body = { rid, value, doId: this.ctx.id.toString(), firstCallOnInstance: first, instanceCall: this.calls, isolate: isolate.id, isolateRequest: isolate.requests };
    if (mem) body.memory = await memory();
    if (where) body.location = await whereAmI();
    await pumpAfter(pump, this.ctx);
    return body;
  }

  /** Same call through `fetch()` instead of RPC. */
  async fetch(request) {
    const url = new URL(request.url);
    const q = url.searchParams;
    const body = await this.hit(q.get("rid"), { pump: q.get("pump") ?? "none", asyncMs: Number(q.get("asyncMs") ?? -1), mem: q.get("mem") === "1", where: q.get("where") === "1" });
    return json(body);
  }
}

/** Control: a Durable Object with no .NET at all, to separate platform activation cost from .NET cost. */
export class PlainCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.n = 0;
  }

  async hit(rid) {
    return { rid, value: ++this.n, doId: this.ctx.id.toString(), firstCallOnInstance: this.n === 1, instanceCall: this.n, isolate: isolate.id, isolateRequest: ++isolate.requests };
  }
}

function stubFor(env, name, hint) {
  // `hint` is a Durable Object location hint (wnam, enam, weur, eeur, apac, oc, afr, me): a cheap second "region".
  return env.COUNTER.get(env.COUNTER.idFromName(name), hint ? { locationHint: hint } : undefined);
}

async function callDo(env, q, rid, extra = {}) {
  const stub = stubFor(env, q.get("name") ?? rid, q.get("hint"));
  const opts = { pump: q.get("pump") ?? "none", asyncMs: Number(q.get("asyncMs") ?? -1), mem: q.get("mem") === "1", where: q.get("where") === "1", ...extra };
  if ((q.get("mode") ?? "rpc") === "fetch") {
    const u = new URL("https://do/hit");
    u.searchParams.set("rid", rid);
    u.searchParams.set("pump", opts.pump);
    u.searchParams.set("asyncMs", String(opts.asyncMs));
    if (opts.mem) u.searchParams.set("mem", "1");
    if (opts.where) u.searchParams.set("where", "1");
    return (await stub.fetch(u)).json();
  }
  return stub.hit(rid, opts);
}

export default {
  async fetch(request, env, ctx) {
    const first = isolate.requests++ === 0;
    const url = new URL(request.url);
    const q = url.searchParams;
    const rid = q.get("rid") ?? "none";
    const meta = { rid, isolate: isolate.id, isolateRequest: isolate.requests, firstRequestInIsolate: first, colo: request.cf?.colo ?? null };
    try {
      switch (url.pathname) {
        case "/hello": {
          const { exports } = await ensureRuntime();
          const greeting = exports.Hello.Greet("workerd");
          return json({ ...meta, kind: "hello", greeting, ...(q.get("mem") === "1" ? { memory: await memory() } : {}), ...(q.get("where") === "1" ? { location: await whereAmI() } : {}) });
        }
        case "/async": {
          // Worker-side async C# call (Task.Delay): needs the timer pump (S1 §4a) on the second and later requests.
          const { exports } = await ensureRuntime();
          return json({ ...meta, kind: "async", value: await exports.Counter.IncrementAsync(Number(q.get("ms") ?? 10)) });
        }
        case "/js":
          // Control: the same Worker bundle (3 MB of wasm/JS present) answering without starting .NET.
          return json({ ...meta, kind: "js", ...(q.get("where") === "1" ? { location: await whereAmI() } : {}) });
        case "/dojs": {
          const id = env.PLAIN.idFromName(q.get("name") ?? rid);
          const stub = env.PLAIN.get(id, q.get("hint") ? { locationHint: q.get("hint") } : undefined);
          return json({ ...meta, kind: "dojs", do: await stub.hit(rid), ...(q.get("where") === "1" ? { location: await whereAmI() } : {}) });
        }
        case "/do":
          return json({ ...meta, kind: "do", mode: q.get("mode") ?? "rpc", do: await callDo(env, q, rid), ...(q.get("where") === "1" ? { location: await whereAmI() } : {}) });
        case "/chain": {
          const { exports } = await ensureRuntime();
          const greeting = exports.Hello.Greet("workerd");
          const d = await callDo(env, q, rid);
          return json({ ...meta, kind: "chain", mode: q.get("mode") ?? "rpc", greeting, do: d, ...(q.get("mem") === "1" ? { memory: await memory() } : {}), ...(q.get("where") === "1" ? { location: await whereAmI() } : {}) });
        }
        case "/pump": {
          // n sequential async C# calls (Task.Delay) on one DO; a call that hangs is reported after timeoutMs.
          const n = Number(q.get("n") ?? 6);
          const timeoutMs = Number(q.get("timeoutMs") ?? 8000);
          const results = [];
          for (let i = 1; i <= n; i++) {
            const t = Date.now();
            const r = await Promise.race([
              callDo(env, q, `${rid}-${i}`, { asyncMs: Number(q.get("asyncMs") ?? 10) }).then((v) => ({ ok: true, value: v.value }), (e) => ({ ok: false, error: String(e?.message ?? e).slice(0, 160) })),
              new Promise((res) => setTimeout(() => res({ ok: false, error: `no answer in ${timeoutMs} ms (hang)` }), timeoutMs)),
            ]);
            results.push({ call: i, ...r });
            if (!r.ok) break;
          }
          return json({ ...meta, kind: "pump", pump: q.get("pump") ?? "none", mode: q.get("mode") ?? "rpc", results });
        }
        default:
          return json({ ...meta, error: "not found" }, 404);
      }
    } catch (e) {
      return json({ ...meta, error: String(e?.stack ?? e).slice(0, 1200) }, 500);
    } finally {
      // The S1 timer pump (specs/spike-s1-result.md §4a) for the Worker's own .NET runtime.
      await pumpAfter(q.get("wpump") ?? "waituntil", ctx);
    }
  },
};
