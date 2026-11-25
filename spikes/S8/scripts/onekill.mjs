// Deployed: one request that allocates `n` MiB (touched, retained) in a single call, then 2 follow-up requests, then the
// Workers Logs events of all three. Shows what the client sees, what the platform logs, and whether the next request
// gets a fresh isolate (and pays the cold start). Run on a worker URL given by SPIKE_WORKER.
//   SPIKE_WORKER=cfnet-s8 node scripts/onekill.mjs --n 600 [--kind touch] [--prefix ""] [--label deployed-1102]
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { accountId, cfApiRaw } from "@cfnet/spikes-shared/lib/cloudflare.mjs";
import { makeRemote } from "./remote.mjs";
import { writeResult } from "./results.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const n = Number(opt("n", 600));
const kind = opt("kind", "touch");
const prefix = opt("prefix", "");
const label = opt("label", `deployed-onekill-${kind}-${n}`);
const remote = await makeRemote();
const startedAt = Date.now() - 3000;
const MiB = 1048576;

const calls = [];
const call = async (name, path) => {
  const r = await remote.get(prefix + path);
  const rec = { name, path, status: r.status, contentType: r.contentType, isolate: r.json?.isolateId ?? r.isolateHeader, isolateRequests: r.json?.isolateRequests, linearMB: r.json?.linearBytes ? Math.round(r.json.linearBytes / MiB * 10) / 10 : undefined, managedMB: r.json?.managed ? Math.round(r.json.managed.managedHeapBytes / MiB * 10) / 10 : r.json?.heapAfter !== undefined ? Math.round(r.json.heapAfter / MiB * 10) / 10 : undefined, errorType: r.json?.errorType || undefined, ms: r.totalMs, bodyHead: r.json ? undefined : (r.text ?? "").slice(0, 500), cfRay: r.cfRay, rid: r.rid };
  calls.push(rec);
  console.log(JSON.stringify(rec));
};
await call("before", "/stats");
await call("allocate", kind === "step" ? `/alloc?kind=step&n=${n}&size=${MiB}&retain=1&bucket=x` : kind === "small" ? `/alloc?kind=small&n=${n}&size=10&retain=1&bucket=x` : `/alloc?kind=${kind}&n=${n}&size=${MiB}&retain=1&bucket=x`);
await call("next1", "/stats");
await call("next2", "/stats");

const wanted = new Set(calls.map((c) => c.rid));
let events = [];
for (let attempt = 0; attempt < 14; attempt++) {
  await sleep(attempt === 0 ? 25000 : 12000);
  const body = { queryId: `s8-${label}`, view: "events", limit: 100, timeframe: { from: startedAt, to: Date.now() + 5000 }, parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: remote.worker }], filterCombination: "and" } };
  events = (await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body })).result?.events?.events ?? [];
  const found = new Set(events.map((e) => e.$workers?.event?.search?.rid).filter(Boolean));
  if ([...wanted].every((r) => found.has(r))) break;
}
const byRid = new Map(events.map((e) => [e.$workers?.event?.search?.rid, e]));
const platform = calls.map((c) => {
  const e = byRid.get(c.rid);
  const w = e?.$workers ?? {};
  return { name: c.name, rid: c.rid, found: Boolean(e), outcome: w.outcome, cpuTimeMs: w.cpuTimeMs, wallTimeMs: w.wallTimeMs, status: w.event?.response?.status, level: e?.$metadata?.level, message: e?.$metadata?.message?.slice(0, 160), error: e?.$metadata?.error, workersKeys: Object.keys(w), scriptVersion: w.scriptVersion?.id };
});
// Also any event of the window that carries an exception or a non-ok outcome (a killed isolate may log separately).
const odd = events.filter((e) => e.$workers?.outcome && e.$workers.outcome !== "ok" || e.$metadata?.error).map((e) => ({ outcome: e.$workers?.outcome, level: e.$metadata?.level, message: e.$metadata?.message?.slice(0, 200), error: e.$metadata?.error, rid: e.$workers?.event?.search?.rid }));
writeResult(`${label}.json`, { label, when: new Date().toISOString(), worker: remote.worker, kind, n, prefix, calls, platform, nonOkEvents: odd });
console.log(JSON.stringify({ platform, nonOkEvents: odd }, null, 1));
