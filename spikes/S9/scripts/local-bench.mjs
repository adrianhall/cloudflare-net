// Local `cf dev` memory/allocation matrix. One FRESH workerd isolate per case, so linear memory (which never shrinks)
// is attributable to that case. Local CPU time is NOT authoritative (other agents share this machine); managed heap,
// allocations and linear memory are deterministic enough to compare.
//   node scripts/local-bench.mjs [--only p=step,opt=a] [--label local]
// Output: results/local-<label>.json
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { allCases, LOCAL_N } from "./cases.mjs";
import { writeResult } from "./results.mjs";

const argv = process.argv.slice(2);
const label = argv.includes("--label") ? argv[argv.indexOf("--label") + 1] : "local";
const only = argv.includes("--only") ? Object.fromEntries(argv[argv.indexOf("--only") + 1].split(",").map((kv) => kv.split("="))) : {};
let port = 8940;

const rssOf = (pgid) => {
  const r = spawnSync("ps", ["-A", "-o", "pgid=,rss="], { encoding: "utf8" });
  return r.stdout.split("\n").reduce((a, l) => {
    const [g, k] = l.trim().split(/\s+/).map(Number);
    return g === pgid ? a + k : a;
  }, 0) * 1024;
};

async function withIsolate(fn) {
  const p = port++;
  const dev = spawn("cf", ["dev", "--port", String(p)], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  try {
    for (let i = 0; i < 80 && !/Ready on/.test(log); i++) await sleep(250);
    if (!/Ready on/.test(log)) throw new Error("cf dev did not start: " + log.slice(-300));
    const get = async (path) => {
      const r = await fetch(`http://localhost:${p}${path}`, { signal: AbortSignal.timeout(120000) });
      const t = await r.text();
      try { return JSON.parse(t); } catch { throw new Error(`${path} -> HTTP ${r.status}: ${t.slice(0, 300)}`); }
    };
    return await fn(get, () => rssOf(dev.pid));
  } finally {
    process.kill(-dev.pid, "SIGTERM");
    await sleep(700);
  }
}

const snap = (s, rss) => ({ linearBytes: s.linearBytes, managedHeap: s.managed.managedHeapBytes, gc: [s.managed.gc0, s.managed.gc1, s.managed.gc2], rssBytes: rss });

const results = [];
for (const c of allCases()) {
  if ((only.p && only.p !== c.p) || (only.opt && only.opt !== c.opt) || (only.dir && only.dir !== c.dir)) continue;
  if (c.na) { results.push({ ...c }); continue; }
  const n = LOCAL_N[c.p];
  const rec = { ...c, n };
  try {
    await withIsolate(async (get, rss) => {
      const base = snap(await get("/stats"), rss());
      const q = `p=${c.p}&dir=${c.dir}&opt=${c.opt}`;
      const loaded = await get(`/run?${q}&n=0&load=1`); // loads the payload (objects for serialise); n=0
      rec.afterLoad = snap(await get("/stats"), rss());
      const one = await get(`/run?${q}&n=1&sample=1`);
      rec.afterOne = snap(await get("/stats"), rss());
      rec.one = { allocThread: one.allocThread, heapBefore: one.heapBefore, heapAfter: one.heapAfter, gc: [one.gc0, one.gc1, one.gc2], elapsedMs: one.elapsedMs, linearBefore: one.linearBefore, linearAfter: one.linearAfter };
      const many = await get(`/run?${q}&n=${n}&sample=1`);
      rec.afterMany = snap(await get("/stats"), rss());
      rec.many = { allocThread: many.allocThread, allocPerOp: many.allocThread / n, heapPeakSampled: many.heapPeakSampled, gc: [many.gc0, many.gc1, many.gc2], elapsedMsLocalNoisy: many.elapsedMs, localMsPerOp: many.elapsedMs / n, sum: many.sum };
      await get("/gc");
      rec.afterGc = snap(await get("/stats"), rss());
      rec.base = base;
      rec.isolate = loaded.isolateId;
      rec.apis = (await get("/stats")).managed;
    });
  } catch (e) {
    rec.error = String(e.message ?? e).slice(0, 300);
  }
  const mb = (b) => (b / 1048576).toFixed(1);
  console.log(`${c.p}/${c.dir}/${c.opt}: ${rec.error ?? `alloc/op ${Math.round(rec.many.allocPerOp)} B, linear ${mb(rec.base.linearBytes)}->${mb(rec.afterMany.linearBytes)} MB, heap after GC ${mb(rec.afterGc.managedHeap)} MB, local ${rec.many.localMsPerOp.toFixed(3)} ms/op`}`);
  results.push(rec);
}
writeResult(`local-${label}.json`, { label, when: new Date().toISOString(), note: "one fresh cf dev isolate per case; local CPU timing is not authoritative", cases: results });
