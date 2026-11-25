// Deployed cost of the bytes -> string step that option (c) needs when the host only has the body bytes
// (TextDecoder.decode of the payload). Platform CPU from Workers Logs, N decodes per request, n=0 fixed cost subtracted.
//   node scripts/decode-bench.mjs [--reps 7] [--label decode]      (Worker must be deployed)
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv, spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { get, median, pct, queryInvocationEvents, resolveHost } from "./platform.mjs";
import { writeResult } from "./results.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const reps = Number(opt("reps", 7));
const label = opt("label", "decode");
const worker = spikeWorkerName("cfnet-s9");
const host = spikeHostname(worker);
const ip = await resolveHost(host);
const stamp = Date.now().toString(36);
const startedAt = Date.now() - 5000;
const N = { small: 100000, d1: 10000, step: 300 };
const reqs = [];
let seq = 0;
const call = (p, n) => {
  const rid = `${stamp}-${seq++}`;
  const r = get(host, ip, `/decode?p=${p}&n=${n}&rid=${rid}`);
  reqs.push({ rid, p, n, status: r.status, isolateRequest: r.json?.requests });
};
call("small", 1); // warm the isolate and payloads
for (let i = 0; i < reps; i++) {
  call("small", 0);
  for (const p of Object.keys(N)) call(p, N[p]);
}
let events = [];
for (let a = 0; a < 20; a++) {
  await sleep(a === 0 ? 30000 : 15000);
  events = await queryInvocationEvents(worker, startedAt, Date.now() + 5000);
  const have = new Set(events.map((e) => e.rid));
  if (reqs.every((r) => have.has(r.rid))) break;
}
const cpu = new Map(events.map((e) => [e.rid, e.cpuTimeMs]));
for (const r of reqs) r.cpuTimeMs = cpu.get(r.rid) ?? null;
const fixed = median(reqs.filter((r) => r.n === 0 && r.isolateRequest > 1).map((r) => r.cpuTimeMs));
const rows = Object.keys(N).map((p) => {
  const v = reqs.filter((r) => r.p === p && r.n === N[p] && r.isolateRequest > 1).map((r) => ((r.cpuTimeMs - fixed) / N[p]) * 1000);
  const r2 = (x) => Math.round(x * 100) / 100;
  return { p, n: N[p], requests: v.length, usPerDecode: { median: r2(median(v)), p25: r2(pct(v, 25)), p75: r2(pct(v, 75)) } };
});
writeResult(`${label}.json`, { label, when: new Date().toISOString(), method: "platform CPU (Workers Logs cpuTimeMs); (median request - median n=0 request)/N", fixedMs: fixed, failures: reqs.filter((r) => r.status !== 200).length, rows });
console.log(JSON.stringify({ fixed, rows }, null, 1));
