// S2 Worker: three cold-start scenarios over the unchanged S1 host shim.
//   GET /hello?rid=..            (a) stateless: starts .NET in this Worker isolate, returns a C# string
//   GET /do?name=..&rid=..       (b) DO activation: the Worker only forwards; the DO starts its own .NET runtime
//   GET /chain?name=..&rid=..    (c) Worker -> DO chain: the Worker starts .NET (hello) and then calls the DO
//   GET /pump?name=..&pump=..    DO timer-pump verification (S1 proposal 4): n sequential async C# calls on one DO
//   GET /orders?rid=..           Orders reference: D1 (100 rows) + C# STJ summary; /orders/workflow runs the OrderWorkflow stub
//   GET /alarm?name=..&n=..&pump=..  DO alarm() running async C# (timer-pump check)
//   GET /js?rid=.. and /dojs?name=..   controls: the same bundle without starting .NET (Worker, and a plain Durable Object)
//   GET /async?ms=..&wpump=..    Worker-side async C# call (pump verification for the fetch handler)
//   add &mem=1 to /hello, /do or /chain to include memory figures (linear memory, managed heap) in the body
// Every response carries `rid` (the harness correlation id), isolate id and per-isolate request number so the
// harness can prove a request really was the first one in a fresh isolate.
//
// host.mjs / prelude.mjs / variant.generated.mjs are the S1 files, staged next to this file by scripts/build.mjs
// (not edited). dotnet/ is the staged S1-style runtime output.
import "./phases.mjs"; // empty unless built with --variant phases (local instrumentation)
import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import nativeModule from "./dotnet/dotnet.native.wasm";
import { ensureRuntime, leak, timing } from "./host.mjs";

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

  /**
   * DO alarm test (chunk B): arms `n` alarms in a row. Each alarm() runs an ASYNC C# call (Task.Delay) and records the
   * outcome in memory only, with no awaited I/O after the C# call returns (S5 "strict": trailing I/O would mask a missing
   * pump). The next alarm is armed BEFORE the C# call for the same reason.
   */
  async startAlarms(n, pump = "none", delayMs = 150) {
    this.alarmsLeft = n;
    this.alarmPump = pump;
    this.alarmLog = [];
    await this.ctx.storage.setAlarm(Date.now() + delayMs);
    return { doId: this.ctx.id.toString(), isolate: isolate.id };
  }

  async alarm() {
    const no = (this.alarmLog?.length ?? 0) + 1;
    this.alarmsLeft--;
    if (this.alarmsLeft > 0) await this.ctx.storage.setAlarm(Date.now() + 200);
    const { exports } = await ensureRuntime();
    const value = await exports.Counter.IncrementAsync(10);
    this.alarmLog.push({ no, value, isolate: isolate.id });
    await pumpAfter(this.alarmPump, this.ctx);
  }

  alarmState() {
    return { isolate: isolate.id, left: this.alarmsLeft, log: this.alarmLog ?? [] };
  }

  /** Same call through `fetch()` instead of RPC. */
  async fetch(request) {
    const url = new URL(request.url);
    const q = url.searchParams;
    const body = await this.hit(q.get("rid"), { pump: q.get("pump") ?? "none", asyncMs: Number(q.get("asyncMs") ?? -1), mem: q.get("mem") === "1", where: q.get("where") === "1" });
    return json(body);
  }
}

/** Orders reference: a two-step Workflow whose steps call C# (one sync, one async). Stub: no persistence. */
export class OrderWorkflow extends WorkflowEntrypoint {
  async run(event, step) {
    const orderId = String(event.payload?.orderId ?? "o-0");
    const validated = await step.do("validate", async () => (await ensureRuntime()).exports.Orders.Validate(orderId));
    const priced = await step.do("price", async () => (await ensureRuntime()).exports.Orders.PriceAsync(orderId, 10));
    return { validated, priced, isolate: isolate.id };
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
        case "/orders": {
          // Orders reference cold request: HTTP -> D1 (100 rows) -> C# STJ source-gen summary.
          const { results } = await env.DB.prepare("SELECT id, customer, total_cents, status FROM orders ORDER BY id LIMIT 100").all();
          if (q.get("part") === "d1") return json({ ...meta, kind: "orders-d1-only", rows: results.length }); // warm-cost breakdown: no C#
          const { exports } = await ensureRuntime();
          const summary = JSON.parse(exports.Orders.Summarize(JSON.stringify(results)));
          return json({ ...meta, kind: "orders", rows: results.length, summary, ...(q.get("mem") === "1" ? { memory: await memory() } : {}) });
        }
        case "/jsonbench": {
          // 1 MiB-class STJ source-gen deserialise on the interpreter vs AOT (the S9 "step" cell shape): the JSON is built in
          // JS (cheap) and handed to C# as a string; C# deserialises it into Order[] and summarises.
          const rows = Number(q.get("rows") ?? 12500);
          const n = Number(q.get("n") ?? 1);
          const data = Array.from({ length: rows }, (_, i) => ({ id: i + 1, customer: "cust-" + (i % 17), total_cents: 1000 + ((i * 37) % 9000), status: ["new", "paid", "shipped"][i % 3] }));
          const text = JSON.stringify(data);
          const { exports } = await ensureRuntime();
          let summary;
          for (let k = 0; k < n; k++) summary = exports.Orders.Summarize(text);
          return json({ ...meta, kind: "jsonbench", bytes: text.length, n, summary: JSON.parse(summary) });
        }
        case "/orders/workflow": {
          const id = q.get("name") ?? rid;
          const instance = await env.ORDERS.create({ id, params: { orderId: id } });
          let status;
          for (let i = 0; i < 20; i++) {
            status = await instance.status();
            if (["complete", "errored", "terminated"].includes(status.status)) break;
            await new Promise((r) => setTimeout(r, 500));
          }
          return json({ ...meta, kind: "workflow", status });
        }
        case "/alarm": {
          // n alarms on a fresh DO instance; reports each alarm's outcome and the isolate it ran in.
          const stub = stubFor(env, q.get("name") ?? rid, q.get("hint"));
          const n = Number(q.get("n") ?? 4);
          const started = await stub.startAlarms(n, q.get("pump") ?? "none");
          let state;
          for (let i = 0; i < 24; i++) {
            await new Promise((r) => setTimeout(r, 500));
            state = await stub.alarmState();
            if (state.log.length >= n) break;
          }
          return json({ ...meta, kind: "alarm", n, pump: q.get("pump") ?? "none", started, state });
        }
        case "/_phases": {
          // LOCAL instrumentation: instantiate timings (needs `--variant phases`) and a stub-instance micro benchmark.
          const imports = {};
          for (const { module, name } of WebAssembly.Module.imports(nativeModule)) (imports[module] ??= {})[name] = () => 0;
          const stub = [];
          for (let i = 0; i < 10; i++) {
            const t = performance.now();
            new WebAssembly.Instance(nativeModule, imports);
            stub.push(Number((performance.now() - t).toFixed(3)));
          }
          await ensureRuntime();
          return json({ ...meta, kind: "phases", initMs: timing.initMs, loaderInstantiateMs: globalThis.__cfwPhases?.instantiate ?? null, stubInstanceMs: stub });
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
