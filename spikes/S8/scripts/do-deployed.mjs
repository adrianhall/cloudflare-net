// Deployed Durable Object memory: (1) K instances each retain `mb` MiB: isolate ids, per-isolate linear memory, sharing;
// (2) idle eviction: an instance that retained memory, queried again after an idle gap; (3) a DO pushed over the limit: the exact
// error the Worker sees, and what the next call to the same instance gets. Sequential requests only.
//   SPIKE_WORKER=cfnet-s8 node scripts/do-deployed.mjs [--k 12] [--mb 40] [--idle 75] [--label deployed-do]
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { makeRemote } from "./remote.mjs";
import { writeResult } from "./results.mjs";
loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const K = Number(opt("k", 12)), MB = Number(opt("mb", 40)), IDLE = Number(opt("idle", 75)), label = opt("label", "deployed-do");
const remote = await makeRemote();
const MiB = 1048576;
const stamp = remote.stamp;
const view = (r) => { const j = r.json ?? {}; return { status: r.status, who: j.who, isolate: j.isolateId ?? r.isolateHeader, isolateRequests: j.isolateRequests, linearMB: j.linearBytes ? Math.round(j.linearBytes / MiB * 10) / 10 : undefined, managedMB: j.managed ? Math.round(j.managed.managedHeapBytes / MiB * 10) / 10 : j.heapAfter !== undefined ? Math.round(j.heapAfter / MiB * 10) / 10 : undefined, retained: j.managed?.retained, doInstancesInIsolate: j.doInstancesInIsolate, ms: r.totalMs, body: j.who ? undefined : (r.text ?? "").slice(0, 400) }; };

const result = { worker: remote.worker, K, MB, instances: [], eviction: null, overLimit: null };
const ws = view(await remote.get("/stats"));
result.workerIsolate = ws.isolate;
console.log("worker", JSON.stringify(ws));
for (let i = 0; i < K; i++) {
  const name = `m${stamp}-${i}`;
  const a = view(await remote.get(`/do/${name}/alloc?kind=touch&n=${MB}&size=${MiB}&retain=1`));
  const s = view(await remote.get(`/do/${name}/stats`));
  const row = { name, afterAlloc: a, stats: s };
  result.instances.push(row);
  console.log(JSON.stringify({ i, isolate: a.isolate, ir: a.isolateRequests, linearAfterAlloc: a.linearMB, linearStats: s.linearMB, status: a.status, sameIsolateAsWorker: a.isolate === ws.isolate, otherDosInIsolate: s.doInstancesInIsolate }));
}
const isos = result.instances.map((r) => r.afterAlloc.isolate);
result.distinctIsolates = new Set(isos).size;
console.log(`${K} DO instances in ${result.distinctIsolates} distinct isolates`);

// (2) idle eviction
const ev = `ev${stamp}`;
const e1 = view(await remote.get(`/do/${ev}/alloc?kind=touch&n=30&size=${MiB}&retain=1`));
console.log("evict before idle", JSON.stringify(e1));
await sleep(IDLE * 1000);
const e2 = view(await remote.get(`/do/${ev}/stats`));
console.log(`after ${IDLE}s idle`, JSON.stringify(e2));
result.eviction = { idleSeconds: IDLE, before: e1, after: e2 };

// (3) over the limit inside a DO
const ov = `ov${stamp}`;
const o0 = view(await remote.get(`/do/${ov}/stats`));
const o1 = view(await remote.get(`/do/${ov}/alloc?kind=touch&n=600&size=${MiB}&retain=1`));
const o2 = view(await remote.get(`/do/${ov}/stats`));
const o3 = view(await remote.get(`/do/${ov}/stats`));
const w2 = view(await remote.get(`/stats`));
result.overLimit = { before: o0, over: o1, next1: o2, next2: o3, workerAfter: w2 };
console.log("over-limit", JSON.stringify(result.overLimit, null, 1));
writeResult(`${label}.json`, { label, when: new Date().toISOString(), ...result });
