// Deployed diagnostic (review item 4d): does a client disconnect during a managed call leave a stateless isolate with a stuck lock / Mono state?
// 1. A: /async?ms=500, the client disconnects at 150 ms. 2. P: /both at +200 ms with the same burst id: `arrived` = 2 proves it reached A's isolate.
// 3. For that isolate: poll /both and /info every 2 s for up to --watch seconds and report when (if) async calls succeed again; the trace is kept.
// Needs a Worker deployed with TRACE=1 (cfnet-s10-fifotrace). Usage: node scripts/diag-abort.mjs --url https://cfnet-s10-fifotrace.<domain> [--reps 4] [--watch 60]
import { writeFileSync } from "node:fs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const c = await makeClient(arg("url"));
const reps = Number(arg("reps", 4));
const watch = Number(arg("watch", 60)) * 1000;
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const out = [];
for (let n = 0; n < reps; n++) {
  const b = `da-${Math.random().toString(36).slice(2, 8)}`;
  const a = c.get(`/async?ms=500&b=${b}`, { abortAfterMs: 150 });
  await sleep(200);
  const p = await c.get(`/both?ms=20&b=${b}`, { timeoutSec: 12 });
  await a;
  const row = { b, probe: p.json, arrivedProof: p.json?.arrived === undefined ? "n/a (/both does not report arrived)" : p.json.arrived };
  // /both does not carry `arrived`; use /async?ms=20 with the same b to read it
  const q = await c.get(`/async?ms=20&b=${b}`, { timeoutSec: 12 });
  row.q = q.json ? { isolate: q.json.isolate, arrived: q.json.arrived } : { status: q.status, text: q.text };
  const iso = p.json?.isolate;
  row.watched = { isolate: iso, samples: [] };
  // Catch the trace of the isolate at once (before any lock/hold timeout can recycle it): parallel /trace requests until that isolate answers.
  for (let i = 0; i < 12 && !row.trace; i++) {
    const rs = await Promise.all(Array.from({ length: 10 }, () => c.get(`/trace`, { timeoutSec: 12 })));
    const hit = rs.find((r) => r.json?.isolate === iso);
    if (hit) row.trace = { atMs: "right after P", probeAsync: p.json?.async, info: { requests: hit.json.requests, failedCalls: hit.json.failedCalls, lock: hit.json.lock }, events: hit.json.events.filter((e) => e.ev !== "step").slice(-200) };
  }
  const t0 = Date.now();
  while (Date.now() - t0 < watch) {
    const r = await c.get(`/both?ms=20`, { timeoutSec: 12 });
    if (r.json?.isolate === iso) row.watched.samples.push({ s: Math.round((Date.now() - t0) / 1000), sync: r.json.sync, async: r.json.async });
    await sleep(500);
  }
  out.push(row);
  console.log(`rep ${n}: isolate ${iso}; P ${JSON.stringify(p.json)}; q ${JSON.stringify(row.q)}; samples on that isolate: ${row.watched.samples.length}, async ok ${row.watched.samples.filter((x) => x.async === "ok").length}; trace ${row.trace ? row.trace.events.length + " events" : "not caught"}`);
  writeFileSync(arg("out", "out/diag-abort.json"), JSON.stringify(out, null, 1) + "\n");
}
