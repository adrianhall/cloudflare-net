// Deployed behaviour at the 128 MB limit: retain data in chunks, one sequential request at a time, until a request fails.
// Records every step (isolate id, linear memory, managed heap), the exact failing response, the follow-up requests (does the
// next request get a fresh isolate, how long does it take) and, from Workers Logs, the platform's outcome for the failing request.
//   SPIKE_WORKER=cfnet-s8 node scripts/limit.mjs --kind large|small|step [--chunk 4] [--max 400] [--label limit-large] [--prefix ""]
//   --prefix "/do/name"   run the same thing inside a Durable Object instance
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { accountId, cfApiRaw } from "@cfnet/spikes-shared/lib/cloudflare.mjs";
import { makeRemote } from "./remote.mjs";
import { writeResult } from "./results.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const kind = opt("kind", "large");
const chunk = Number(opt("chunk", 4));
const maxMB = Number(opt("max", 400));
const label = opt("label", `limit-${kind}`);
const prefix = opt("prefix", "");
const MiB = 1048576;
const remote = await makeRemote();
const q = kind === "touch" ? `/alloc?kind=touch&n=${chunk}&size=${MiB}&retain=1&bucket=fill` : kind === "large" ? `/alloc?kind=large&n=${chunk}&size=${MiB}&retain=1&bucket=fill` : kind === "step" ? `/alloc?kind=step&n=1&size=${MiB}&retain=1&bucket=fill` : `/alloc?kind=small&n=20000&size=5&retain=1&bucket=fill`;
const startedAt = Date.now() - 5000;

const steps = [];
let failure = null;
let heapMB = 0;
let replacement = null; // the isolate answering changed without any request failing: the platform recycled it between requests
for (let i = 0; i < 400 && heapMB < maxMB; i++) {
  const r = await remote.get(prefix + q);
  const prevIso = steps.at(-1)?.isolate;
  if (prevIso && (r.json?.isolateId ?? r.isolateHeader) !== prevIso && !(r.status !== 200)) {
    replacement = { afterIsolate: prevIso, lastLinearMB: steps.at(-1).linearMB, lastManagedMB: steps.at(-1).managedMB, lastIsolateRequests: steps.at(-1).isolateRequests, newIsolate: r.json?.isolateId, newIsolateRequests: r.json?.isolateRequests, ms: r.totalMs };
    console.log("REPLACED:", JSON.stringify(replacement));
    break;
  }
  const rec = { i, status: r.status, isolate: r.json?.isolateId ?? r.isolateHeader, linearMB: r.json ? Math.round(r.json.linearBytes / MiB * 10) / 10 : null, managedMB: r.json ? Math.round(r.json.heapAfter / MiB * 10) / 10 : null, ms: r.totalMs, isolateRequests: r.json?.isolateRequests, err: r.json?.errorType || undefined, rid: r.rid };
  steps.push(rec);
  console.log(JSON.stringify(rec));
  if (r.status !== 200 || r.json?.errorType) {
    failure = { ...rec, contentType: r.contentType, cfRay: r.cfRay, bodyHead: (r.text ?? "").slice(0, 700), curlExit: r.curlExit };
    break;
  }
  heapMB = rec.managedMB;
}

const follow = [];
if (failure) {
  console.log("FAILURE:", JSON.stringify(failure));
  for (let k = 0; k < 4; k++) {
    const r = await remote.get(`${prefix}/stats`);
    const f = { k, status: r.status, isolate: r.json?.isolateId ?? r.isolateHeader, isolateRequests: r.json?.isolateRequests, linearMB: r.json ? Math.round(r.json.linearBytes / MiB * 10) / 10 : null, managedMB: r.json?.managed ? Math.round(r.json.managed.managedHeapBytes / MiB * 10) / 10 : null, ms: r.totalMs, bodyHead: r.json ? undefined : (r.text ?? "").slice(0, 300), rid: r.rid };
    follow.push(f);
    console.log("follow-up:", JSON.stringify(f));
  }
}

// Workers Logs: raw events of this run (the failing request and the follow-ups), unreduced, so the outcome and any exception text are kept.
const wanted = new Set([failure?.rid, ...follow.map((f) => f.rid), steps.at(-2)?.rid].filter(Boolean));
let events = [];
for (let attempt = 0; attempt < 14 && wanted.size; attempt++) {
  await sleep(attempt === 0 ? 25000 : 12000);
  const body = { queryId: `s8-${label}`, view: "events", limit: 200, timeframe: { from: startedAt, to: Date.now() + 5000 }, parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: remote.worker }], filterCombination: "and" } };
  const res = await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body });
  events = res.result?.events?.events ?? [];
  const found = new Set(events.map((e) => e.$workers?.event?.search?.rid).filter(Boolean));
  const missing = [...wanted].filter((r) => !found.has(r));
  console.log(`logs: ${events.length} events, ${missing.length} wanted still missing`);
  if (!missing.length) break;
}
const platform = events.filter((e) => wanted.has(e.$workers?.event?.search?.rid)).map((e) => ({ rid: e.$workers.event.search.rid, outcome: e.$workers.outcome, cpuTimeMs: e.$workers.cpuTimeMs, wallTimeMs: e.$workers.wallTimeMs, executionModel: e.$workers.executionModel, level: e.$metadata?.level, message: e.$metadata?.message, error: e.$metadata?.error, status: e.$workers?.event?.response?.status, exceptions: e.$workers?.diagnosticsChannelEvents ?? undefined, logs: e.$workers?.logs}));
// Also keep any event of the run that is not a plain "ok" outcome.
const odd = events.filter((e) => e.$workers?.outcome && e.$workers.outcome !== "ok").map((e) => ({ rid: e.$workers.event?.search?.rid, outcome: e.$workers.outcome, message: e.$metadata?.message, error: e.$metadata?.error, level: e.$metadata?.level }));
writeResult(`${label}.json`, { label, when: new Date().toISOString(), worker: remote.worker, kind, chunk, prefix, steps, failure, replacement, follow, platform, nonOkEvents: odd });
console.log("platform events:", JSON.stringify(platform, null, 1).slice(0, 3000));
console.log("non-ok events:", JSON.stringify(odd));
