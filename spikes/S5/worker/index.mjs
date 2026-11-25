// S5 Worker: one .NET host, five entry kinds (fetch, queue, scheduled, Workflow, Durable Object) that all call C#.
import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";
import { ensureRuntime, isolate, nextSeq, pump } from "./host.mjs";

export * from "./do-exports.generated.mjs"; // Counter | Tally | nothing, by S5_DO_STEP (scripts/build.mjs)

/** Runs the two C# calls every entry kind uses: a sync export and an async export (Task.Delay + JS promise). */
async function csharp(name, ms) {
  const { exports } = await ensureRuntime();
  const sync = exports.Hello.Greet(name);
  const asyncResult = await exports.Interop.GreetAsync(name, ms);
  return { sync: sync.slice(0, 40), async: asyncResult };
}

/** Appends start/end events to the Recorder Durable Object; a missing `end` means the invocation hung. */
async function record(env, kind, phase, seq, detail) {
  const stub = env.RECORDER.get(env.RECORDER.idFromName("log"));
  await stub.add(kind, phase, isolate.id, seq, typeof detail === "string" ? detail : JSON.stringify(detail ?? null));
}

/**
 * Wraps one invocation of an entry kind: logs start, runs C#, applies the pump in `finally`.
 * PUMP=on     pump applied, `end` recorded before returning.
 * PUMP=off    no pump, but the awaited `end` record is trailing I/O that may itself keep the context alive ("lenient").
 * PUMP=strict no pump and no I/O after the C# call returns; the outcome is carried in memory and written by the
 *             next invocation's `start` record as `prev=ok#<seq>` (a missing/hung call never sets it).
 */
async function invoke(kind, ctx, env, name, ms = 20) {
  const seq = nextSeq(kind);
  const strict = env.PUMP === "strict";
  await record(env, kind, "start", seq, `pump=${env.PUMP} prev=${isolate.last[kind] ?? "none"}`);
  try {
    const result = await csharp(`${kind}-${seq}`, ms);
    isolate.last[kind] = `ok#${seq}`;
    if (!strict) await record(env, kind, "end", seq, result.async);
    return { kind, seq, isolate: isolate.id, ...result };
  } catch (e) {
    await record(env, kind, "error", seq, String(e?.stack ?? e).slice(0, 400));
    throw e;
  } finally {
    pump(ctx, env);
  }
}

export class Recorder extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, kind TEXT, phase TEXT, isolate TEXT, seq INTEGER, detail TEXT)",
    );
  }
  add(kind, phase, isolateId, seq, detail) {
    this.ctx.storage.sql.exec("INSERT INTO log(ts,kind,phase,isolate,seq,detail) VALUES (?,?,?,?,?,?)", new Date().toISOString(), kind, phase, isolateId, seq, detail);
  }
  list(limit = 100) {
    return this.ctx.storage.sql.exec("SELECT id,ts,kind,phase,isolate,seq,detail FROM log ORDER BY id DESC LIMIT ?", limit).toArray().reverse();
  }
  clear() {
    this.ctx.storage.sql.exec("DELETE FROM log");
  }
  /** Durable Object entry kind: C# called from inside the DO (RPC method). */
  async csharp(name, ms) {
    const seq = nextSeq("do");
    try {
      const result = await csharp(`do-${seq}`, ms);
      return { kind: "do", seq, isolate: isolate.id, ...result };
    } finally {
      pump(this.ctx, this.env);
    }
  }
}

/** Workflow entry kind: two steps; step 1 calls sync C#, step 2 awaits an async C# method. */
export class Pipeline extends WorkflowEntrypoint {
  async run(event, step) {
    const name = event.payload?.name ?? "wf";
    const ms = event.payload?.ms ?? 30;
    const a = await step.do("sync-csharp", async () => {
      const seq = nextSeq("workflow-step1");
      try {
        const { exports } = await ensureRuntime();
        const r = exports.Hello.Greet(`${name}-step1`);
        if (this.env.PUMP !== "strict") await record(this.env, "workflow", "step1", seq, r.slice(0, 40));
        return { isolate: isolate.id, seq, greeting: r.slice(0, 60) };
      } finally {
        pump(this.ctx, this.env);
      }
    });
    const b = await step.do("async-csharp", async () => {
      const seq = nextSeq("workflow-step2");
      await record(this.env, "workflow", "step2-start", seq, `pump=${this.env.PUMP}`);
      try {
        const { exports } = await ensureRuntime();
        const r = await exports.Interop.GreetAsync(`${name}-step2`, ms);
        if (this.env.PUMP !== "strict") await record(this.env, "workflow", "step2-end", seq, r);
        return { isolate: isolate.id, seq, result: r };
      } finally {
        pump(this.ctx, this.env);
      }
    });
    // Extra async steps (payload.steps > 2) test several async C# calls on one isolate within one workflow instance.
    const extra = [];
    for (let k = 3; k <= (event.payload?.steps ?? 2); k++) {
      extra.push(
        await step.do(`async-csharp-${k}`, async () => {
          const seq = nextSeq("workflow-step2");
          try {
            const { exports } = await ensureRuntime();
            const r = await exports.Interop.GreetAsync(`${name}-step${k}`, ms);
            return { isolate: isolate.id, seq, result: r.slice(0, 50) };
          } finally {
            pump(this.ctx, this.env);
          }
        }),
      );
    }
    return { a, b, extra };
  }
}

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2) + "\n", { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const q = url.searchParams;
    try {
      switch (url.pathname) {
        case "/":
          return json({ ok: true, pump: env.PUMP, isolate: isolate.id, extraModules: isolate.extraModules, extraBytes: isolate.extraBytes, invocations: isolate.invocations });
        case "/hello": {
          // fetch entry kind, sync C# only (no recorder: also works in the lean profile)
          nextSeq("fetch-hello");
          const { exports } = await ensureRuntime();
          return json({ isolate: isolate.id, greeting: exports.Hello.Greet(q.get("name") ?? "workerd") });
        }
        case "/async":
          if (!env.RECORDER) {
            const { exports } = await ensureRuntime();
            return json({ isolate: isolate.id, r: await exports.Interop.GreetAsync("lean", Number(q.get("ms") ?? 20)) });
          }
          return json(await invoke("fetch", ctx, env, "fetch", Number(q.get("ms") ?? 20)));
        // Raw routes for scripts/wedge-repro.mjs: no Recorder I/O, so nothing but the pump (PUMP=on) can keep the context alive.
        case "/raw/sync": {
          // Sync C# calls only, with a JS timer between two of them so overlapping requests interleave their C# calls.
          const { exports } = await ensureRuntime();
          const first = exports.Hello.Greet("raw1");
          await new Promise((r) => setTimeout(r, Number(q.get("ms") ?? 300)));
          const second = exports.Hello.Greet("raw2");
          pump(ctx, env);
          return json({ isolate: isolate.id, ok: first.length > 0 && second.length > 0 });
        }
        case "/raw/async": {
          // Async C# (Task.Delay + JS promise); the only wait is the managed one.
          const { exports } = await ensureRuntime();
          try {
            return json({ isolate: isolate.id, r: await exports.Interop.GreetAsync("raw", Number(q.get("ms") ?? 300)) });
          } finally {
            pump(ctx, env);
          }
        }
        case "/raw/js": {
          // Control: JS-only async wait, runtime started but not used for the wait.
          await ensureRuntime();
          await new Promise((r) => setTimeout(r, Number(q.get("ms") ?? 300)));
          pump(ctx, env);
          return json({ isolate: isolate.id, ok: true });
        }
        case "/do/async": {
          const stub = env.RECORDER.get(env.RECORDER.idFromName("log"));
          return json(await stub.csharp("do", Number(q.get("ms") ?? 20)));
        }
        case "/enqueue": {
          const n = Number(q.get("n") ?? 3);
          await env.JOBS.sendBatch(Array.from({ length: n }, (_, i) => ({ body: { i, at: Date.now() } })));
          return json({ enqueued: n });
        }
        case "/workflow/start": {
          const inst = await env.PIPELINE.create({ params: { name: q.get("name") ?? "wf", ms: Number(q.get("ms") ?? 30), steps: Number(q.get("steps") ?? 2) } });
          return json({ id: inst.id });
        }
        case "/workflow/status":
          return json(await (await env.PIPELINE.get(q.get("id"))).status());
        case "/log": {
          const stub = env.RECORDER.get(env.RECORDER.idFromName("log"));
          return json(await stub.list(Number(q.get("limit") ?? 60)));
        }
        case "/log/clear": {
          const stub = env.RECORDER.get(env.RECORDER.idFromName("log"));
          await stub.clear();
          return json({ cleared: true });
        }
        case "/counter/inc":
        case "/counter/get": {
          if (!env.COUNTER) return json({ error: "no COUNTER binding in this deploy step" }, 404);
          const stub = env.COUNTER.get(env.COUNTER.idFromName("c1"));
          return json(await (url.pathname === "/counter/inc" ? stub.inc() : stub.get()));
        }
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e?.stack ?? e).slice(0, 1500), isolate: isolate.id }, 500);
    }
  },

  /** Queue consumer entry kind. */
  async queue(batch, env, ctx) {
    for (const msg of batch.messages) {
      await invoke("queue", ctx, env, "queue", 20);
      msg.ack();
    }
  },

  /** Scheduled (cron) entry kind. */
  async scheduled(event, env, ctx) {
    await invoke("scheduled", ctx, env, "scheduled", 20);
  },
};
