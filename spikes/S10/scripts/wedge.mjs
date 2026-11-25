// "Permanent wedge" attempts: does an overlapping/aborted burst leave the isolate permanently broken?
// Local:    node scripts/wedge.mjs --local --mode pump [--targets worker,do-rpc] [--out results/wedge-local-pump.json]
// Deployed: node scripts/wedge.mjs --url https://cfnet-s10-pump.<domain> --mode pump ...
// Each scenario runs on a FRESH isolate (a fresh `cf dev` locally, a fresh DO name deployed; the stateless Worker on a deployed target is only
// proven to be one isolate when responses carry the same isolate id before and after). After the scenario: probes (sync, async 20 ms) right away,
// after 1 s, 3 s and 8 s; the verdict is `recovers` (all probes ok), `transient` (first probes fail, later ok) or `WEDGED` (all fail).
// Scenarios:
//   abort-all         K async 500 ms, every client disconnects at 100 ms
//   abort-first       the first (timer owner) disconnects at 50 ms; the others wait (300 ms)
//   abort-others      the first completes (300 ms); the others disconnect at 50 ms
//   short-then-long   a short call (10 ms) ends while a long call (600 ms) is in flight
//   cold-burst        K requests as the *first* requests of a fresh isolate (runtime not started)
//   burst-then-abort  an overlapping burst (K-1 die), then a client abort of the survivor mid-call, then probes
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const mode = arg("mode", "pump");
const targets = arg("targets", "worker,do-rpc").split(",");
const K = Number(arg("k", 4));
const reps = Number(arg("reps", 3));
const local = args.includes("--local");
const port = Number(arg("port", 8810));
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const runId = Math.random().toString(36).slice(2, 7);
const scenarios = arg("scenarios", "abort-all,abort-first,abort-others,short-then-long,cold-burst,burst-then-abort").split(",");

let dev;
let base = arg("url");
const results = [];

async function session(label) {
  // fresh isolate per scenario
  if (local) {
    if (dev) stopDev(dev);
    dev = await startDev({ mode, trace: "0", port });
    return { client: await makeClient(dev.base), doName: `x-${label}` };
  }
  return { client: await makeClient(base), doName: `s10-w-${mode}-${runId}-${label}` };
}

const p = (target, doName, kind, ms) => (target === "worker" ? `/${kind}?ms=${ms}` : `/do/${doName}/${kind}?ms=${ms}&via=${target === "do-rpc" ? "rpc" : "fetch"}`);

async function probe(c, target, doName) {
  const s = await c.get(p(target, doName, "sync", 0), { timeoutSec: 10 });
  const a = await c.get(p(target, doName, "async", 20), { timeoutSec: 10 });
  return { sync: s.status, async: a.status, isolate: a.json?.isolate ?? s.json?.isolate };
}

for (const target of targets) {
  for (const sc of scenarios) {
    for (let rep = 0; rep < reps; rep++) {
      const { client: c, doName } = await session(`${target}-${sc}-${rep}`);
      const get = (kind, ms, opt) => c.get(p(target, doName, kind, ms), opt);
      if (sc !== "cold-burst") await get("async", 20); // warm
      let burst = [];
      if (sc === "abort-all") burst = await Promise.all(Array.from({ length: K }, () => get("async", 500, { abortAfterMs: 100 })));
      else if (sc === "abort-first") {
        const first = get("async", 300, { abortAfterMs: 50 });
        await sleep(5);
        burst = await Promise.all([first, ...Array.from({ length: K - 1 }, () => get("async", 300))]);
      } else if (sc === "abort-others") {
        const first = get("async", 300);
        await sleep(5);
        burst = await Promise.all([first, ...Array.from({ length: K - 1 }, () => get("async", 300, { abortAfterMs: 50 }))]);
      } else if (sc === "short-then-long") {
        burst = await Promise.all([get("async", 10), get("async", 600), get("async", 600)]);
      } else if (sc === "cold-burst") burst = await Promise.all(Array.from({ length: K }, () => get("async", 100)));
      else if (sc === "burst-then-abort") {
        burst = await Promise.all(Array.from({ length: K }, () => get("async", 200)));
        burst.push(await get("async", 500, { abortAfterMs: 100 }));
      }
      const probes = [];
      for (const wait of [0, 1000, 2000, 5000]) {
        await sleep(wait);
        probes.push({ afterMs: wait, ...(await probe(c, target, doName)) });
      }
      const allOk = (x) => x.sync === 200 && x.async === 200;
      const verdict = probes.every(allOk) ? "recovers" : probes.every((x) => !allOk(x)) ? "WEDGED" : probes.slice(-1)[0] && allOk(probes.slice(-1)[0]) ? "transient" : "degraded";
      const row = { target, scenario: sc, rep, burstStatuses: burst.map((r) => r.status), burstExit: burst.map((r) => r.exit), probes, verdict };
      results.push(row);
      console.log(`${mode} ${target} ${sc}#${rep}: burst [${row.burstStatuses}] probes ${probes.map((x) => (allOk(x) ? "ok" : `${x.sync}/${x.async}`)).join(" ")} => ${verdict}`);
    }
  }
}
if (dev) stopDev(dev);
if (arg("out")) writeFileSync(arg("out"), JSON.stringify({ when: new Date().toISOString(), mode, k: K, reps, results }, null, 2) + "\n");
