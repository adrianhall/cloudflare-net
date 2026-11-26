// Round-3 C1 soak: N bursts of K overlapping requests (mixed or equal) against the `mutexfifo` Worker, counting stuck holders.
// Local:    node scripts/soak.mjs --local --shape mixed --bursts 1500 --out out/soak-local-mixed.json
// Deployed: node scripts/soak.mjs --url https://cfnet-s10-soak.<domain> --shape equal --bursts 1500 --out out/soak-deployed-equal.json
// Every async response carries `ls` (lock summary of its isolate: counters, suspect flag, hold-time histogram), so the per-isolate end state is known without polling.
// A "stuck holder" is any burst with a failed request, or a response whose isolate reports an incident/suspect. For each one the isolate's flight-recorder incidents
// (lock events, Mono timer entries, heartbeat and poll timestamps) are fetched at once (locally from the single isolate; deployed by parallel /incidents requests
// until the isolate answers) and written to <out>.incidents.json. Locally the dev server is restarted after an incident so the soak continues on a fresh isolate.
// Sleeps: `pmset -g log` Sleep/Wake lines inside the run window are recorded; any burst longer than SLOW_BURST_S is listed with its duration (nothing is excluded silently).
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const local = args.includes("--local");
const shape = arg("shape", "mixed");
const K = Number(arg("k", 16));
const bursts = Number(arg("bursts", 1500));
const xq = arg("xq", "&lt=8000&ht=5000"); // short lock/hold timeouts so a stuck holder shows within seconds; queue waits and holds in these runs are ~2 s and ~0.1 s
const mode = arg("mode", "mutexfifo");
const SLOW_BURST_S = 15;
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const runId = Math.random().toString(36).slice(2, 7); // burst ids are unique per run: the per-isolate `arrived` counter would otherwise add up across runs on the same isolates (it did for the first deployed equal soaks)
const port = Number(arg("port", 8810));
let dev;
let client;
async function connect() {
  if (local) {
    if (dev) stopDev(dev);
    dev = await startDev({ mode, trace: "0", port });
    client = await makeClient(dev.base);
  } else client = await makeClient(arg("url"));
}
await connect();

const requestsFor = () => Array.from({ length: K }, (_, i) => (shape === "equal" || i % 2 === 0 ? { path: `/async?ms=100&ls=1${xq}` } : { path: `/sync?ls=1${xq}` }));
const startedAt = new Date();
const perIsolate = new Map(); // isolate -> latest ls (by hold.n)
const groupSizes = {};
let ge8Bursts = 0, maxGroup = 0, okBursts = 0, reqOk = 0, reqTotal = 0, restarts = 0;
const failures = [];
const incidentsOut = [];
const slowBursts = [];
const seenIncidentIsolates = new Set();

async function harvestIncidents(label, isolateHint) {
  if (local) {
    const r = await client.get("/incidents", { timeoutSec: 10 });
    if (r.json) incidentsOut.push({ label, isolate: r.json.isolate, summary: r.json.summary, incidents: r.json.incidents });
    return;
  }
  const found = new Map();
  for (let round = 0; round < 12; round++) {
    const rs = await Promise.all(Array.from({ length: 10 }, () => client.get("/incidents", { timeoutSec: 12 })));
    for (const r of rs) if (r.json?.incidents?.length && !found.has(r.json.isolate)) found.set(r.json.isolate, r.json);
    if (isolateHint && found.has(isolateHint)) break;
  }
  for (const j of found.values()) if (!seenIncidentIsolates.has(j.isolate + j.incidents.length)) { seenIncidentIsolates.add(j.isolate + j.incidents.length); incidentsOut.push({ label, isolate: j.isolate, summary: j.summary, incidents: j.incidents }); }
}

for (let n = 0; n < bursts; n++) {
  const t0 = Date.now();
  const reqs = requestsFor();
  const b = `soak-${runId}-${n}`;
  const res = await Promise.all(reqs.map((r) => client.get(`${r.path}&b=${b}`, { timeoutSec: 20 })));
  const dur = (Date.now() - t0) / 1000;
  if (dur > SLOW_BURST_S) slowBursts.push({ burst: n, seconds: Number(dur.toFixed(1)), at: new Date(t0).toISOString() });
  const oks = res.filter((r) => r.status === 200);
  reqTotal += res.length;
  reqOk += oks.length;
  const by = new Map();
  let newIncident = false;
  for (const r of oks) {
    const j = r.json;
    if (!j?.isolate) continue;
    by.set(j.isolate, Math.max(by.get(j.isolate) ?? 0, j.arrived ?? 1));
    if (j.ls) {
      const prev = perIsolate.get(j.isolate);
      if (!prev || j.ls.hold.n >= prev.hold.n) perIsolate.set(j.isolate, j.ls);
      if (j.ls.incidents > 0 || j.ls.suspect) newIncident = newIncident || !seenIncidentIsolates.has(`${j.isolate}:${j.ls.incidents}`) && (seenIncidentIsolates.add(`${j.isolate}:${j.ls.incidents}`), true);
    }
  }
  for (const m of by.values()) { groupSizes[m] = (groupSizes[m] ?? 0) + 1; maxGroup = Math.max(maxGroup, m); }
  if ([...by.values()].some((m) => m >= 8)) ge8Bursts++;
  if (oks.length === res.length) okBursts++;
  const failed = res.filter((r) => r.status !== 200);
  if (failed.length || newIncident) {
    const rec = { burst: n, at: new Date(t0).toISOString(), seconds: Number(dur.toFixed(1)), failed: failed.map((r) => ({ status: r.status, ms: r.ms, text: (r.json?.error ?? r.text ?? "").slice(0, 120) })), incidentReported: newIncident };
    failures.push(rec);
    console.log(`burst ${n}: ${failed.length} failed, incident ${newIncident} (${dur.toFixed(1)} s)`);
    await harvestIncidents(`burst ${n}`, by.keys().next().value);
    if (local) { restarts++; await connect(); }
  }
  if ((n + 1) % 100 === 0) console.log(`${shape} ${local ? "local" : "deployed"}: ${n + 1}/${bursts} bursts, ok ${okBursts}, requests ${reqOk}/${reqTotal}, failures ${failures.length}, isolates ${perIsolate.size}`);
  await sleep(10);
}
const endedAt = new Date();
if (!local) await harvestIncidents("final sweep", null);

// aggregates: per-isolate end state (last ls seen); for local also the exact /summary of the last isolate
const agg = { holdTimeouts: 0, lockTimeouts: 0, orphans: 0, orphanReleases: 0, orphanCleared: 0, rescues: 0, reentries: 0, suspectIsolates: 0, maxQueue: 0, incidents: 0 };
const hist = Array(9).fill(0);
let holdMax = 0;
for (const ls of perIsolate.values()) {
  const st = ls.stats;
  agg.holdTimeouts += st.holdTimeouts; agg.lockTimeouts += st.lockTimeouts; agg.orphans += st.orphans; agg.orphanReleases += st.orphanReleases; agg.orphanCleared += st.orphanCleared; agg.rescues += st.rescues;
  agg.reentries += ls.managed.reentries; agg.maxQueue = Math.max(agg.maxQueue, st.maxQueue); agg.incidents += ls.incidents; if (ls.suspect) agg.suspectIsolates++;
  ls.hold.hist.forEach((c, i) => (hist[i] += c));
  holdMax = Math.max(holdMax, ls.hold.max ?? 0);
}
let exact = null;
if (local) exact = (await client.get("/summary", { timeoutSec: 10 })).json?.summary?.hold ?? null;
const BUCKETS = ["<50", "<100", "<150", "<200", "<300", "<500", "<1000", "<3000", ">=3000"];
const total = hist.reduce((a, c) => a + c, 0);
const q = (p) => { let acc = 0; for (let i = 0; i < hist.length; i++) { acc += hist[i]; if (acc >= p * total) return BUCKETS[i]; } return null; };
// pmset sleep/wake lines in the run window
const pm = spawnSync("pmset", ["-g", "log"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout.split("\n").filter((l) => / (Sleep|Wake|DarkWake) /.test(l));
const inWindow = pm.filter((l) => { const t = Date.parse(l.slice(0, 25).replace(" +0000", "Z").replace(" ", "T")); return t >= startedAt.getTime() - 60000 && t <= endedAt.getTime() + 60000; }).map((l) => l.replace(/\s+/g, " ").slice(0, 200));
const out = {
  label: `${local ? "local" : "deployed"} ${shape} K=${K}`, mode, startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), minutes: Number(((endedAt - startedAt) / 60000).toFixed(1)),
  bursts, okBursts, requests: reqTotal, requestsOk: reqOk, restartsAfterIncident: restarts,
  groupSizeHistogram: groupSizes, maxGroup, burstsWithGroupGE8: ge8Bursts, isolatesSeen: perIsolate.size,
  lockStatsSummedOverIsolatesSeen: agg, holdMs: { histogram: Object.fromEntries(BUCKETS.map((b, i) => [b, hist[i]])), p50Bucket: q(0.5), p95Bucket: q(0.95), max: holdMax, exactLocal: exact },
  failures, slowBursts, pmsetSleepWakeInWindow: inWindow, incidentsFile: incidentsOut.length ? `${arg("out", "out/soak")}.incidents.json` : null,
};
if (arg("out")) writeFileSync(arg("out"), JSON.stringify(out, null, 1) + "\n");
if (incidentsOut.length) writeFileSync(`${arg("out", "out/soak")}.incidents.json`, JSON.stringify(incidentsOut, null, 1) + "\n");
console.log(JSON.stringify({ ...out, failures: out.failures.length, slowBursts: out.slowBursts.length }, null, 1));
if (dev) stopDev(dev);
