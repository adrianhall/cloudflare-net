// Long observation of a deployed Worker (review item 4c): sample every INTERVAL seconds for N samples; each sample sends SEQ sequential `/both` requests
// (sync call, then an async call raced against a 3 s timer) and records the isolate ids and outcomes. Used to show that a poisoned baseline isolate stays poisoned.
// Usage: node scripts/observe.mjs --url https://cfnet-s10-pump.<domain> [--poison] [--interval 180] [--samples 9] [--seq 12] --out results/observation-pump.json
import { writeFileSync } from "node:fs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const c = await makeClient(arg("url"));
const interval = Number(arg("interval", 180)) * 1000;
const samples = Number(arg("samples", 9));
const seq = Number(arg("seq", 12));
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const t0 = Date.now();
const out = { when: new Date().toISOString(), intervalSec: interval / 1000, seq, samples: [] };

if (args.includes("--poison")) {
  // 15 bursts of 16 overlapping async calls: the stateless baseline leaves isolates poisoned.
  let ok = 0, total = 0;
  for (let n = 0; n < 15; n++) {
    const rs = await Promise.all(Array.from({ length: 16 }, () => c.get("/async?ms=100", { timeoutSec: 8 })));
    total += rs.length;
    ok += rs.filter((r) => r.status === 200).length;
  }
  out.poison = { bursts: 15, k: 16, requestsOk: ok, requests: total, endedAt: new Date().toISOString() };
  console.log(`poison: ${ok}/${total} ok`);
}
for (let i = 0; i < samples; i++) {
  if (i > 0) await sleep(interval);
  const rows = [];
  for (let j = 0; j < seq; j++) {
    const r = await c.get(`/both?ms=20&b=obs-${i}-${j}`, { timeoutSec: 12 });
    rows.push({ status: r.status, isolate: r.json?.isolate ?? null, sync: r.json?.sync ?? null, async: r.json?.async ?? (r.text ?? null) });
  }
  const isolates = {};
  for (const r of rows) if (r.isolate) { const e = (isolates[r.isolate] ??= { n: 0, asyncOk: 0 }); e.n++; if (r.async === "ok") e.asyncOk++; }
  const sample = { minutesSinceStart: Number(((Date.now() - t0) / 60000).toFixed(1)), at: new Date().toISOString(), asyncOk: rows.filter((r) => r.async === "ok").length, n: rows.length, isolates, statuses: [...new Set(rows.map((r) => r.status + ":" + String(r.async).slice(0, 24)))] };
  out.samples.push(sample);
  console.log(`t+${sample.minutesSinceStart} min: async ok ${sample.asyncOk}/${sample.n}; isolates ${Object.keys(isolates).length} ${JSON.stringify(isolates)}`);
  writeFileSync(arg("out", "out/observation.json"), JSON.stringify(out, null, 1) + "\n");
}
