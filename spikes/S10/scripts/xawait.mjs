// Reconciles two observations (review item 2b): overlapping requests that await a MANAGED task are cancelled ("hung") after a few ms, while the
// requests of a cold burst that await the SHARED INIT promise are not. Pure JS, no .NET:
//   foreign  K requests; the first creates a promise and its timer, the others await that SAME promise (created by another request's context)
//   local    K requests; each awaits a promise created in its OWN context, all resolved by the first request's timer (what Mono does for GreetAsync)
// Deployed Durable Object (--target do, a fresh DO name per burst) and deployed stateless Worker (--target worker; requests spread over isolates, so only
// groups proven by the `arrived` counter count: waiters expected = sum over isolates of (arrived - 1)).
// Usage: node scripts/xawait.mjs --local [--k 4] [--reps 10] [--ms 150] [--out results/xawait-local.json]
//        node scripts/xawait.mjs --url https://cfnet-s10-<mode>.<domain> ...
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const k = Number(arg("k", 4));
const reps = Number(arg("reps", 10));
const ms = Number(arg("ms", 150));
const local = args.includes("--local");
let dev;
let base = arg("url");
if (local) {
  dev = await startDev({ mode: "pump", trace: "0", port: Number(arg("port", 8810)), cwd: arg("cwd", process.cwd()) });
  base = dev.base;
}
const c = await makeClient(base);
const rows = [];
for (const kind of ["foreign", "local"]) {
  let ok = 0, total = 0, creatorOk = 0, waiterOk = 0, waiters = 0;
  const target = arg("target", local ? "worker" : "worker");
  const early = { ok: 0, total: 0 }, late = { ok: 0, total: 0 }; // first 30 vs last 100 reps: promises allocated in cold vs hot (optimised) code (workerd #8228)
  let expectedWaiters = 0;
  for (let n = 0; n < reps; n++) {
    const b = `${kind}-${Math.random().toString(36).slice(2, 8)}`;
    const p = target === "do" ? `/do/xa-${b}/x/await?via=fetch&` : "/x/await?";
    const res = await Promise.all(Array.from({ length: k }, async (_, i) => { await new Promise((r) => setTimeout(r, i === 0 ? 0 : 3)); return c.get(`${p}kind=${kind}&ms=${ms}&b=${b}`, { timeoutSec: 8 }); }));
    const byIso = new Map();
    for (const r of res) {
      total++;
      const bucket = n < 30 ? early : n >= reps - 100 ? late : null;
      if (bucket) { bucket.total++; if (r.status === 200) bucket.ok++; }
      if (r.status === 200) {
        ok++;
        if (r.json.role === "creator") creatorOk++; else waiterOk++;
        byIso.set(r.json.isolate, Math.max(byIso.get(r.json.isolate) ?? 0, r.json.arrived ?? 1));
      }
    }
    expectedWaiters += [...byIso.values()].reduce((a, m) => a + (m - 1), 0);
  }
  const row = { kind, target, k, reps, firstReps30: early, lastReps100: late, requests: total, ok, creatorOk, waiterOk, failed: total - ok, ...(local || target === "do" ? {} : { expectedWaitersProvenByArrivals: expectedWaiters }) };
  rows.push(row);
  console.log(`${kind} (${target}): K=${k} x ${reps}: ${ok}/${total} ok (creators ${creatorOk}, waiters ${waiterOk}); failed ${total - ok}${row.expectedWaitersProvenByArrivals != null ? `; waiters expected on proven co-location ${expectedWaiters}` : ""}`);
}
if (dev) stopDev(dev);
if (arg("out")) writeFileSync(arg("out"), JSON.stringify({ when: new Date().toISOString(), local, ms, rows }, null, 1) + "\n");
