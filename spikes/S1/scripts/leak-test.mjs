// Handle-release leak test driver (S1 chunk C, exit criterion 8). Drives /leak/churn and samples /leak/stats.
//   node scripts/leak-test.mjs --target local|deployed [--requests 100000] [--concurrency 16] [--sample 10000]
//                              [--n 50] [--dispose 0|1] [--label name]
// local:    expects `cf dev` on http://localhost:8787; also samples the workerd process RSS (JS-heap proxy) via ps.
// deployed: https://<worker>.<CLOUDFLARE_DOMAIN> with the service token headers from spikes/.secrets (not printed);
//           records the set of isolate ids seen (isolate recycling / fan-out).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spikeHostname, spikeWorkerName, loadRepoEnv } from "../../shared/lib/spike.mjs";
import { readTokenFile } from "../../shared/lib/service-token.mjs";

const arg = (k, d) => (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : d);
const target = arg("target", "local");
const total = Number(arg("requests", 100000));
const conc = Number(arg("concurrency", 16));
const sampleEvery = Number(arg("sample", 10000));
const n = Number(arg("n", 50));
const dispose = arg("dispose", "0");
const label = arg("label", `${target}-dispose${dispose}`);

loadRepoEnv();
let base, headers = {};
if (target === "local") base = "http://localhost:8787";
else {
  base = `https://${spikeHostname(spikeWorkerName("cfnet-s1"))}`;
  const t = readTokenFile();
  headers = { "CF-Access-Client-Id": t.client_id, "CF-Access-Client-Secret": t.client_secret };
}

const workerdRssMb = () => {
  if (target !== "local") return null;
  try {
    const pids = execFileSync("pgrep", ["-f", "workerd serve"], { encoding: "utf8" }).trim().split("\n");
    const rss = pids.map((p) => Number(execFileSync("ps", ["-o", "rss=", "-p", p], { encoding: "utf8" }).trim()) / 1024);
    return Number(Math.max(...rss).toFixed(1));
  } catch { return null; }
};

const get = async (path) => {
  const r = await fetch(base + path, { headers });
  const body = await r.text();
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${body.slice(0, 200)}`);
  return body;
};
const stats = async (extra = "/leak/stats") => JSON.parse(await get(extra));

const samples = [];
const isolates = new Set();
const snap = async (done, tag = "") => {
  const s = await stats();
  isolates.add(s.isolateId);
  samples.push({ done, tag, isolateId: s.isolateId, reqsInIsolate: s.requestsToThisIsolate, linearMB: s.linearMemoryBytes / 1048576, managedHeapMB: Number((s.managed.managedHeapBytes / 1048576).toFixed(2)), gc0: s.managed.gcCount0, gc2: s.managed.gcCount2, hostCreated: s.host.created, hostFinalized: s.host.finalized, workerdRssMB: workerdRssMb() });
  console.log(JSON.stringify(samples.at(-1)));
};

console.log(`target=${target} base=${base} requests=${total} concurrency=${conc} n=${n} dispose=${dispose}`);
await get("/"); // warm / init
await snap(0, "start");
let done = 0, failed = 0, nextSample = sampleEvery;
const started = Date.now();
async function worker() {
  while (done < total) {
    done++;
    try {
      await get(`/leak/churn?n=${n}&dispose=${dispose}`);
      if (target === "deployed") {
        // piggy-back isolate id observation sparsely
      }
    } catch (e) { failed++; if (failed < 5) console.log("fail:", String(e).slice(0, 160)); }
  }
}
const sampler = (async () => {
  while (done < total) {
    if (done >= nextSample) { const at = nextSample; nextSample += sampleEvery; await snap(at); }
    await new Promise((r) => setTimeout(r, 200));
  }
})();
await Promise.all([...Array.from({ length: conc }, worker), sampler]);
await snap(total, "end");
const gc = await stats("/leak/gc");
samples.push({ done: total, tag: "after forced GC", isolateId: gc.isolateId, linearMB: gc.linearMemoryBytes / 1048576, managedHeapMB: Number((gc.managed.gcCount0 >= 0 ? gc.managed.managedHeapBytes / 1048576 : 0).toFixed(2)), gc2: gc.managed.gcCount2, hostCreated: gc.host.created, hostFinalized: gc.host.finalized, workerdRssMB: workerdRssMb() });
console.log(JSON.stringify(samples.at(-1)));
const result = { label, target, total, failed, concurrency: conc, n, dispose, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), isolatesSeen: [...isolates], samples };
mkdirSync("out", { recursive: true });
writeFileSync(`out/leak-${label}.json`, JSON.stringify(result, null, 2));
console.log(`done: ${total} requests, ${failed} failed, ${result.seconds}s, isolates seen: ${result.isolatesSeen.join(",")}`);
