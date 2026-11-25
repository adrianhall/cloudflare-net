// Deployed CPU benchmark: platform-reported CPU time per invocation (Workers Logs), N operations per request.
//   node scripts/deploy-bench.mjs [--reps 7] [--target-ms 300] [--label deployed] [--local results/local-local-r2.json]
// Per case: cpu_per_op = (median cpuTimeMs of the case's requests - median fixed per-request cost) / N - loop-per-iteration.
// The fixed cost is a request with n=0; the loop cost is an `opt=none` request with a large n (empty-loop baseline).
// Requests that were the first in their isolate (runtime init + payload build) are excluded from the median and counted.
// Needs the Worker deployed (SPIKE_WORKER=cfnet-s9 npx spike deploy) and the repo .env (Workers Logs read).
import { writeFileSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv, spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { allCases } from "./cases.mjs";
import { get, median, pct, queryInvocationEvents, resolveHost } from "./platform.mjs";
import { writeResult } from "./results.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const reps = Number(opt("reps", 7));
const targetMs = Number(opt("target-ms", 300));
const label = opt("label", "deployed");
const localFile = opt("local", "results/local-local-r2.json");
const only = opt("only") ? Object.fromEntries(opt("only").split(",").map((kv) => kv.split("="))) : {};
const worker = spikeWorkerName("cfnet-s9");
const host = spikeHostname(worker);
const stamp = Date.now().toString(36);

const local = JSON.parse(readFileSync(localFile, "utf8"));
const localMsPerOp = new Map(local.cases.filter((c) => c.many).map((c) => [`${c.p}/${c.dir}/${c.opt}`, c.many.localMsPerOp]));

const ip = await resolveHost(host);
if (!ip) throw new Error(`cannot resolve ${host} yet`);
const startedAt = Date.now() - 5000;

/** Iterations per request so one request burns about targetMs of (local) time; at least 1. */
function iterationsFor(c) {
  const ms = localMsPerOp.get(`${c.p}/${c.dir}/${c.opt}`);
  return Math.max(1, Math.min(400000, Math.round(targetMs / Math.max(ms ?? 1, 0.002))));
}

const cases = allCases().filter((c) => !c.na && (!only.p || only.p === c.p) && (!only.opt || only.opt === c.opt) && (!only.dir || only.dir === c.dir)).map((c) => ({ ...c, n: iterationsFor(c) }));
const requests = []; // {rid, kind, case, n, status, resp}
let seq = 0;
function call(kind, c, n, extra = "") {
  const rid = `${stamp}-${seq++}`;
  const q = c ? `p=${c.p}&dir=${c.dir}&opt=${c.opt}` : "p=small&dir=de&opt=none";
  const r = get(host, ip, `/run?${q}&n=${n}&load=1&rid=${rid}${extra}`);
  const rec = { rid, kind, p: c?.p ?? "small", dir: c?.dir ?? "de", opt: c?.opt ?? "none", n, status: r.status, isolateId: r.json?.isolateId, isolateRequest: r.json?.requests, didLoad: r.json?.didLoad, linearAfter: r.json?.linearAfter, allocThread: r.json?.allocThread, curlMs: r.totalMs, sum: r.json?.sum, error: r.status === 200 ? undefined : (r.text ?? JSON.stringify(r.json)).slice(0, 200) };
  requests.push(rec);
  return rec;
}

console.log(`deployed bench against ${host}: ${cases.length} cases x ${reps} reps (+fixed/loop baselines), target ${targetMs} ms per request`);
// Warm-up: touch every case once so payload loads happen before measurement (still recorded; excluded as non-first when warm).
for (const c of cases) call("warmup", c, 1);
for (let rep = 0; rep < reps; rep++) {
  call("fixed", null, 0);
  call("loop", null, 500000);
  for (const c of cases) {
    const r = call("case", c, c.n);
    if (r.status !== 200) console.log(`  ${c.p}/${c.dir}/${c.opt} rep ${rep}: HTTP ${r.status} ${r.error}`);
  }
  console.log(`rep ${rep + 1}/${reps} done (${requests.length} requests)`);
}
const endedAt = Date.now() + 5000;

// Workers Logs ingestion lags; poll until every rid is present (or give up).
const want = new Set(requests.filter((r) => r.status === 200).map((r) => r.rid));
let events = [];
for (let attempt = 0; attempt < 24; attempt++) {
  await sleep(attempt === 0 ? 30000 : 15000);
  events = await queryInvocationEvents(worker, startedAt, endedAt);
  const have = new Set(events.map((e) => e.rid).filter(Boolean));
  const missing = [...want].filter((r) => !have.has(r)).length;
  console.log(`logs: ${events.length} events, ${missing} requests still missing`);
  if (!missing) break;
}
const byRid = new Map(events.filter((e) => e.rid).map((e) => [e.rid, e]));
for (const r of requests) {
  const e = byRid.get(r.rid);
  r.cpuTimeMs = e?.cpuTimeMs ?? null;
  r.wallTimeMs = e?.wallTimeMs ?? null;
  r.outcome = e?.outcome ?? null;
}

const measured = requests.filter((r) => r.status === 200 && Number.isFinite(r.cpuTimeMs));
const fixed = measured.filter((r) => r.kind === "fixed" && r.isolateRequest > 1 && !r.didLoad).map((r) => r.cpuTimeMs);
const loopReq = measured.filter((r) => r.kind === "loop" && r.isolateRequest > 1 && !r.didLoad).map((r) => r.cpuTimeMs);
const fixedMs = median(fixed);
const loopPerIterUs = ((median(loopReq) - fixedMs) / 500000) * 1000;
const rows = cases.map((c) => {
  const rs = measured.filter((r) => r.kind === "case" && r.p === c.p && r.dir === c.dir && r.opt === c.opt);
  const warm = rs.filter((r) => r.isolateRequest > 1 && !r.didLoad);
  const usPerOp = (r) => ((r.cpuTimeMs - fixedMs) / c.n) * 1000 - loopPerIterUs;
  const vals = warm.map(usPerOp);
  return {
    p: c.p, dir: c.dir, opt: c.opt, n: c.n,
    requests: rs.length, coldExcluded: rs.length - warm.length,
    cpuMsPerRequest: warm.map((r) => r.cpuTimeMs),
    usPerOp: { median: round(median(vals)), p25: round(pct(vals, 25)), p75: round(pct(vals, 75)), min: round(Math.min(...vals)), max: round(Math.max(...vals)) },
    isolates: [...new Set(rs.map((r) => r.isolateId))].length,
  };
});
function round(x) { return Number.isFinite(x) ? Math.round(x * 100) / 100 : null; }

const failures = requests.filter((r) => r.status !== 200);
const summary = {
  label, when: new Date().toISOString(), worker, targetMs, reps,
  method: "platform CPU time (Workers Logs cpuTimeMs per invocation); cpu/op = (median request CPU - median n=0 request CPU)/N - empty-loop per-iteration",
  fixedPerRequestMs: { median: fixedMs, samples: fixed }, loopPerIterUs: round(loopPerIterUs), loopRequestsMs: loopReq,
  requestsTotal: requests.length, requestsWithPlatformCpu: measured.length, failures: failures.length,
  isolateIds: [...new Set(requests.map((r) => r.isolateId).filter(Boolean))].length,
  maxLinearBytesSeen: Math.max(...requests.map((r) => r.linearAfter ?? 0)),
  rows,
};
writeResult(`${label}.json`, summary);
writeFileSync(`out/${label}-requests.json`, JSON.stringify(requests, null, 1));
console.log(`fixed ${fixedMs} ms/request, loop ${summary.loopPerIterUs} us/iteration, ${failures.length} failures`);
for (const r of rows) console.log(`${r.p}/${r.dir}/${r.opt}: ${r.usPerOp.median} us/op (p25 ${r.usPerOp.p25}, p75 ${r.usPerOp.p75}) n=${r.n}, ${r.requests} req (${r.coldExcluded} cold), ${r.isolates} isolates`);
