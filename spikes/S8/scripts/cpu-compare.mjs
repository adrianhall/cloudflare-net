// Deployed CPU cost (platform-reported cpuTimeMs per invocation from Workers Logs) of transient workloads on one worker.
// Run it on each build (e.g. cfnet-s8 = default GC, cfnet-s8-v = nursery-size=1m) and compare the medians/sums.
//   SPIKE_WORKER=cfnet-s8 node scripts/cpu-compare.mjs --label cpu-base [--reps 40]
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { accountId, cfApiRaw } from "@cfnet/spikes-shared/lib/cloudflare.mjs";
import { percentile } from "@cfnet/spikes-shared/lib/measure.mjs";
import { makeRemote } from "./remote.mjs";
import { writeResult } from "./results.mjs";
loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const label = opt("label", "cpu"), reps = Number(opt("reps", 40));
const remote = await makeRemote();
const MiB = 1048576;
const SHAPES = {
  step: `/alloc?kind=step&n=1&size=${MiB}&retain=0&bucket=w`,
  d1: `/alloc?kind=d1&n=20&size=0&retain=0&bucket=w`,
  small: `/alloc?kind=small&n=20000&size=10&retain=0&bucket=w`,
  large: `/alloc?kind=large&n=8&size=${MiB}&retain=0&bucket=w`,
};
const startedAt = Date.now() - 3000;
const reqs = [];
await remote.get("/stats");
for (const [name, path] of Object.entries(SHAPES)) {
  for (let i = 0; i < reps; i++) {
    const r = await remote.get(path);
    reqs.push({ shape: name, rid: r.rid, status: r.status, isolate: r.json?.isolateId, ir: r.json?.isolateRequests });
  }
}
let events = [];
for (let attempt = 0; attempt < 16; attempt++) {
  await sleep(attempt === 0 ? 30000 : 15000);
  events = [];
  let offset;
  for (let page = 0; page < 10; page++) {
    const body = { queryId: `s8-${label}`, view: "events", limit: 100, timeframe: { from: startedAt, to: Date.now() + 5000 }, parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: remote.worker }], filterCombination: "and" }, ...(offset ? { offset } : {}) };
    const ev = (await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body })).result?.events?.events ?? [];
    events.push(...ev);
    if (ev.length < 100) break;
    offset = ev.at(-1).$metadata.id;
  }
  const have = new Set(events.map((e) => e.$workers?.event?.search?.rid));
  if (reqs.every((r) => have.has(r.rid))) break;
}
const cpu = new Map(events.map((e) => [e.$workers?.event?.search?.rid, e.$workers?.cpuTimeMs]));
const out = {};
for (const name of Object.keys(SHAPES)) {
  const v = reqs.filter((r) => r.shape === name && r.ir > 1).map((r) => cpu.get(r.rid)).filter(Number.isFinite);
  out[name] = { n: v.length, medianCpuMs: percentile(v, 50), p95CpuMs: percentile(v, 95), sumCpuMs: v.reduce((a, b) => a + b, 0) };
  console.log(name, JSON.stringify(out[name]));
}
writeResult(`${label}.json`, { label, when: new Date().toISOString(), worker: remote.worker, reps, note: "platform cpuTimeMs per invocation (Workers Logs); first request in an isolate excluded", out });
