// Deployed dead-runtime study (build with EmccMaximumHeapSize=64 MiB so a small-object fill ends in the fatal GC abort).
//   Part W (Worker): poison the runtime; try /reinit; probe sequentially with the isolate id on every response at 1 s, 10 s and
//   30 s intervals for up to ~5 minutes or until a new isolate answers; if none does, recover with the JS-only /suicide trick.
//   Part D (Durable Object): poison a DO instance; probe; ctx.abort() via /do/<name>/abort; does the next call get a fresh
//   instance and a fresh, working runtime?
//   SPIKE_WORKER=cfnet-s8-v node scripts/dead-runtime.mjs [--label deployed-dead-runtime] [--probe-minutes 5]
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { makeRemote } from "./remote.mjs";
import { writeResult } from "./results.mjs";
loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const only = opt("only", "all"); // "do" skips the Worker part
const label = opt("label", "deployed-dead-runtime"), probeMinutes = Number(opt("probe-minutes", 5));
const remote = await makeRemote();
const t0 = Date.now();
const view = (r) => ({ tSec: Math.round((Date.now() - t0) / 1000), status: r.status, isolate: r.json?.isolateId ?? r.isolateHeader, workerIsolate: r.workerIsolateHeader, isolateRequests: r.json?.isolateRequests, retained: r.json?.managed?.retained, linearMB: r.json?.linearBytes ? Math.round(r.json.linearBytes / 1048576 * 10) / 10 : undefined, ms: r.totalMs, body: r.json ? undefined : (r.text ?? "").trim().slice(0, 240) });
const log = (tag, v) => console.log(tag, JSON.stringify(v));
const SMALL = (bucket) => `/alloc?kind=small&n=20000&size=5&retain=1&bucket=${bucket}`;
const out = { worker: remote.worker, when: new Date().toISOString(), worker_part: {}, do_part: {} };

// ---------- Part W ----------
if (only !== "do") {
const W = out.worker_part;
W.baseline = view(await remote.get("/stats")); log("W baseline", W.baseline);
W.poison = [];
for (let i = 0; i < 20; i++) {
  const v = view(await remote.get(SMALL("w")));
  W.poison.push(v); log("W poison", v);
  if (v.status !== 200) break;
}
W.poisonIsolate = W.poison.at(-1).isolate;
W.reinit = view(await remote.get("/reinit")); log("W reinit", W.reinit);
W.reinitAfter = view(await remote.get("/stats")); log("W stats after reinit", W.reinitAfter);
W.hostlog = (await remote.get("/hostlog")).json?.consoleHead?.slice(0, 3).map((l) => l.replace(/\n[\s\S]*/, "").slice(0, 200));
W.probes = [];
const schedule = [[1000, 60], [10000, 12], [30000, 4]];
const deadline = Date.now() + probeMinutes * 60000;
let recoveredByPlatform = false;
outer: for (const [gap, count] of schedule) {
  for (let i = 0; i < count; i++) {
    if (Date.now() > deadline) break outer;
    await sleep(gap);
    const v = { gapMs: gap, ...view(await remote.get("/stats")) };
    W.probes.push(v);
    if (v.isolate && v.isolate !== W.poisonIsolate) { recoveredByPlatform = true; log("W NEW ISOLATE", v); break outer; }
  }
}
W.probeSummary = { count: W.probes.length, sameIsolateAll: W.probes.every((p) => p.isolate === W.poisonIsolate), statuses: [...new Set(W.probes.map((p) => p.status))], seconds: W.probes.at(-1)?.tSec - W.poison.at(-1).tSec, recoveredByPlatform };
console.log("W probe summary", JSON.stringify(W.probeSummary));
W.recovery = { suicide: view(await remote.get("/suicide?mb=600")) }; log("W suicide", W.recovery.suicide);
W.recovery.next = [view(await remote.get("/stats")), view(await remote.get("/stats"))]; log("W next", W.recovery.next);

}

// ---------- Part D ----------
const D = out.do_part;
const name = `dead${remote.stamp}`;
D.baseline = view(await remote.get(`/do/${name}/stats`)); log("D baseline", D.baseline);
D.poison = [];
for (let i = 0; i < 20; i++) {
  const v = view(await remote.get(`/do/${name}${SMALL("d")}`));
  D.poison.push(v); log("D poison", v);
  if (v.status !== 200) break;
}
D.probes = [];
for (let i = 0; i < 6; i++) { await sleep(5000); const v = view(await remote.get(`/do/${name}/stats`)); D.probes.push(v); log("D probe", v); }
D.abort = view(await remote.get(`/do/${name}/abort`)); log("D abort", D.abort);
D.afterAbort = [];
for (let i = 0; i < 4; i++) { const v = view(await remote.get(`/do/${name}/stats`)); D.afterAbort.push(v); log("D after abort", v); }
D.afterAbortAlloc = view(await remote.get(`/do/${name}/alloc?kind=large&n=2&size=1048576&retain=0`)); log("D after abort alloc", D.afterAbortAlloc);
// the JS-memory trick inside the DO: the platform resets the DO's isolate ("exceeded its memory limit and was reset")
D.suicide = view(await remote.get(`/do/${name}/suicide?mb=600`)); log("D suicide", D.suicide);
D.afterSuicide = [view(await remote.get(`/do/${name}/stats`)), view(await remote.get(`/do/${name}/alloc?kind=large&n=2&size=1048576&retain=0`)), view(await remote.get(`/do/${name}/stats`))]; log("D after suicide", D.afterSuicide);
// autoabort: poison a second instance, then a call with autoabort=1 detects the dead runtime and aborts
const name2 = `deadauto${remote.stamp}`;
D.auto = { poison: [] };
for (let i = 0; i < 20; i++) { const v = view(await remote.get(`/do/${name2}${SMALL("d")}`)); D.auto.poison.push(v); if (v.status !== 200) break; }
D.auto.detect = view(await remote.get(`/do/${name2}/stats?autoabort=1`)); log("D autoabort call", D.auto.detect);
D.auto.next = [view(await remote.get(`/do/${name2}/stats`)), view(await remote.get(`/do/${name2}/alloc?kind=large&n=2&size=1048576&retain=0`))]; log("D auto next", D.auto.next);
writeResult(`${label}.json`, { label, ...out });
