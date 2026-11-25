// Warm-request CPU for chosen paths on the currently deployed build (sequential; requests that land on a new isolate are
// dropped). Platform CPU/wall from Workers Logs, matched by rid.
//   node scripts/warm.mjs --label orders-jit --count 12 --paths "/orders,/orders?part=d1,/jsonbench?rows=12500&n=1"
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv, spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { queryInvocationEvents, resolveHost, summarize, timedCurl } from "@cfnet/spikes-shared/lib/measure.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const label = opt("label", "warm");
const count = Number(opt("count", 12));
const paths = opt("paths", "/orders").split(",");
const worker = spikeWorkerName("cfnet-s2");
const host = spikeHostname(worker);
const ip = await resolveHost(host);
const startedAt = Date.now();
const stamp = Date.now().toString(36);
const rows = [];
paths.forEach((path, pi) => {
  for (let i = 0; i < 3 + count; i++) {
    const rid = `warm-${stamp}-${pi}-${i}`;
    const r = timedCurl(host, ip, `${path}${path.includes("?") ? "&" : "?"}rid=${rid}`);
    let json = null;
    try { json = JSON.parse(r.body); } catch { /* keep null */ }
    rows.push({ path, rid, warmup: i < 3, status: r.timings?.status, firstInIsolate: json?.firstRequestInIsolate, isolate: json?.isolate, ext: r.timings, bytes: json?.bytes });
  }
});
let events = [];
for (let a = 0; a < 16; a++) {
  events = await queryInvocationEvents(worker, startedAt - 60_000, Date.now() + 60_000);
  if (rows.every((r) => events.some((e) => e.rid === r.rid))) break;
  await sleep(15_000);
}
for (const r of rows) {
  const e = events.find((x) => x.rid === r.rid && x.executionModel === "stateless");
  r.cpuTimeMs = e?.cpuTimeMs;
  r.wallTimeMs = e?.wallTimeMs;
}
const summary = {};
for (const path of paths) {
  const ok = rows.filter((r) => r.path === path && !r.warmup && r.status === 200 && r.firstInIsolate === false);
  summary[path] = { used: ok.length, cpuMs: summarize(ok.map((r) => r.cpuTimeMs)), wallMs: summarize(ok.map((r) => r.wallTimeMs)) };
}
const doc = { label, worker, generatedAt: new Date().toISOString(), summary, rows };
writeFileSync(`results/warm-${label}.json`, JSON.stringify(doc, null, 1) + "\n");
for (const [p, s] of Object.entries(summary)) console.log(p.padEnd(40), `n=${s.used} cpu p50=${s.cpuMs.p50} p95=${s.cpuMs.p95} max=${s.cpuMs.max} | wall p50=${s.wallMs.p50}`);
