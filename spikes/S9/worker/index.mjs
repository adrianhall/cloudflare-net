// S9 Worker: routes drive the benchmark harness in C#. All timing is done by the platform (Workers Logs CPU time) or,
// locally only, by `elapsedMs` (deployed performance.now() does not advance during CPU work: S1 §4c).
import { ensureRuntime, payload, dropPayloads, linearMemoryBytes, isolateId, counters } from "./host.mjs";
import * as host from "./host.mjs";
import { PAY, expectedChecksum } from "./payloads.mjs";

const OPT = { none: 0, a: 1, b: 2, c: 3, d: 4, cbytes: 5 };
const json = (obj, status = 200) => new Response(JSON.stringify(obj) + "\n", { status, headers: { "content-type": "application/json" } });

const loaded = new Set();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("S9 JSON footprint benchmark\n"); // harness smoke check
    counters.requests++;
    const q = url.searchParams;
    try {
      const { api, exports } = await ensureRuntime();
      const B = exports.Bench;
      const pName = q.get("p") ?? "small";
      const pay = PAY[pName];
      const dir = q.get("dir") === "ser" ? 1 : 0;
      const stats = () => ({ isolateId, requests: counters.requests, linearBytes: linearMemoryBytes(api), managed: JSON.parse(B.Stats()) });

      switch (url.pathname) {
        case "/decode": {
          // Option (c) input step: UTF-8 bytes -> JS string (what the host does when it only has the body bytes).
          const bytes = payload(pName).bytes;
          const n = Number(q.get("n") ?? 1);
          const dec = new TextDecoder();
          let total = 0;
          const t0 = performance.now();
          for (let i = 0; i < n; i++) total += dec.decode(bytes).length;
          return json({ p: pName, n, total, elapsedMs: performance.now() - t0, isolateId, requests: counters.requests });
        }
        case "/stats":
          return json(stats());
        case "/payloads": {
          const out = {};
          for (const k of Object.keys(PAY)) out[k] = payload(k).bytes.length;
          return json(out);
        }
        case "/load": {
          // objects=1 builds the typed source objects (needed for serialise); the bytes are always loaded.
          const before = stats();
          const p = payload(pName);
          B.Load(pay, p.bytes, q.get("objects") === "1");
          return json({ pName, bytes: p.bytes.length, before, after: stats() });
        }
        case "/unload": {
          B.Unload();
          dropPayloads();
          loaded.clear();
          return json(stats());
        }
        case "/gc":
          B.CollectNow();
          return json(stats());
        case "/run": {
          const opt = OPT[q.get("opt") ?? "none"];
          const n = Number(q.get("n") ?? 1);
          const sample = q.get("sample") === "1";
          let didLoad = false;
          // lazy payload load: the first run for a payload loads it (objects only when serialising)
          if (q.get("load") === "1") {
            // Idempotent per isolate (so a measured request does not pay for it again). The typed source objects
            // are only built for serialise. Option (c) has no C# parser in a c-only build: it seeds from the Sink.
            const needObjects = dir === 1;
            const key = `${pName}:${needObjects ? "obj" : "bytes"}:${opt === OPT.c ? "c" : "x"}`;
            if (!loaded.has(key)) {
              B.Load(pay, payload(pName).bytes, needObjects && opt !== OPT.c);
              if (needObjects && opt === OPT.c) seedFromJs(exports, pay);
              loaded.add(key);
              didLoad = true;
            }
          }
          const lin0 = linearMemoryBytes(api);
          const t0 = performance.now();
          const m = JSON.parse(B.Run(opt, pay, dir, n, sample));
          const elapsedMs = performance.now() - t0;
          return json({ opt: q.get("opt"), p: pName, dir: q.get("dir") ?? "de", ...m, elapsedMs, linearBefore: lin0, linearAfter: linearMemoryBytes(api), isolateId, requests: counters.requests, didLoad });
        }
        case "/verify": {
          // Correctness of every strategy against the JS-computed expectation, for all payloads and both directions.
          const out = [];
          for (const name of Object.keys(PAY)) {
            const p = payload(name);
            const expected = expectedChecksum(name, p.object);
            B.Load(PAY[name], p.bytes, true);
            for (const opt of ["a", "b", "c", "d", "cbytes"]) {
              if (opt === "cbytes") continue;
              const rec = { p: name, opt };
              try {
                rec.deserializeChecksum = B.DeserializeOnce(OPT[opt], PAY[name]);
                rec.deserializeOk = rec.deserializeChecksum === expected;
              } catch (e) {
                rec.deserializeError = String(e.message ?? e).slice(0, 160);
              }
              try {
                let text;
                if (opt === "c") {
                  B.Run(OPT.c, PAY[name], 1, 1, false);
                  text = host.lastStringified;
                } else {
                  text = new TextDecoder().decode(B.Serialize(OPT[opt], PAY[name]));
                }
                // the serialised output must parse back to exactly the source object
                rec.serializeOk = JSON.stringify(JSON.parse(text)) === JSON.stringify(p.object);
                rec.serializedBytes = new TextEncoder().encode(text).length;
                rec.sourceBytes = p.bytes.length;
              } catch (e) {
                rec.serializeError = String(e.message ?? e).slice(0, 160);
              }
              out.push(rec);
            }
          }
          return json(out);
        }
        default:
          return json({ error: "not found" }, 404);
      }
    } catch (e) {
      return json({ error: String(e?.stack ?? e).slice(0, 1500) }, 500);
    } finally {
      // DEC-65: keep the request context alive so Mono's zero-delay timeouts fire.
      ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 0)));
    }
  },
};

/** For option (c) serialise: the typed source objects come from the Sink (JS parse + typed handoff), not a C# parser. */
function seedFromJs(exports, pay) {
  const B = exports.Bench;
  // run the deserialise path once so Data.SinkSmall/SinkD1 exist, then copy them into Data.Obj
  B.Run(OPT.c, pay, 0, 1, false);
  exports.Sink.Seed(pay);
}
