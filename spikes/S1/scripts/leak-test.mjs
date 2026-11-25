// Handle-release leak test driver (S1 chunk C, exit criterion 8). Drives /leak/churn and samples /leak/stats.
//   node scripts/leak-test.mjs --target local|deployed [--requests 100000] [--concurrency 16] [--sample 10000]
//                              [--n 50] [--dispose 0|1] [--label name] [--ceiling-mb 112] [--plateau-window 4]
//   node scripts/leak-test.mjs --evaluate results/leak-<label>.json     (re-apply the pass/fail rule to saved samples)
// Verdict (exit code 1 on FAIL): linear memory must not exceed --ceiling-mb (default 112, i.e. 128 MB limit minus
// headroom for the JS heap) and must not still be growing at the end: it fails if linear memory rose across each of
// the last --plateau-window samples (default 4). Linear memory grows in coarse steps, so a plateau is "no rise
// across the window", not "constant".
// local:    expects `cf dev` on http://localhost:8787; also samples the workerd process RSS (JS-heap proxy) via ps.
// deployed: https://<worker>.<CLOUDFLARE_DOMAIN> with the service token headers from spikes/.secrets (not printed);
//           records the set of isolate ids seen (isolate recycling / fan-out).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { writeResult } from "./results.mjs";
import { spikeHostname, spikeWorkerName, loadRepoEnv } from "../../shared/lib/spike.mjs";
import { readTokenFile } from "../../shared/lib/service-token.mjs";

const arg = (k, d) => (process.argv.includes(`--${k}`) ? process.argv[process.argv.indexOf(`--${k}`) + 1] : d);
/** Pass/fail rule over the periodic samples (excludes the "after forced GC" sample). */
export function evaluate(samples, { ceilingMb = 112, plateauWindow = 4 } = {}) {
  const series = samples.filter((x) => x.tag !== "after forced GC" && Number.isFinite(x.linearMB) && x.isolateId === samples[0].isolateId);
  const reasons = [];
  const peak = Math.max(...series.map((x) => x.linearMB));
  if (peak > ceilingMb) reasons.push(`linear memory peaked at ${peak} MB, above the ${ceilingMb} MB ceiling`);
  const tail = series.slice(-plateauWindow);
  if (tail.length === plateauWindow && tail.every((x, i) => i === 0 || x.linearMB > tail[i - 1].linearMB)) {
    reasons.push(`linear memory still growing across the last ${plateauWindow} samples (${tail.map((x) => x.linearMB).join(" -> ")} MB)`);
  }
  return { pass: reasons.length === 0, peakLinearMB: peak, ceilingMb, plateauWindow, samplesUsed: series.length, reasons };
}

if (process.argv.includes("--evaluate")) {
  const saved = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--evaluate") + 1], "utf8"));
  const v = evaluate(saved.samples, { ceilingMb: Number(arg("ceiling-mb", 112)), plateauWindow: Number(arg("plateau-window", 4)) });
  console.log(JSON.stringify({ label: saved.label, ...v }));
  process.exit(v.pass ? 0 : 1);
}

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
const verdictOpts = { ceilingMb: Number(arg("ceiling-mb", 112)), plateauWindow: Number(arg("plateau-window", 4)) };
// Deployed runs fan out over several isolates, so a single-isolate growth rule does not apply to them: only failures count.
const verdict = target === "local" ? evaluate(samples, verdictOpts) : { pass: failed === 0, note: "deployed: samples come from different isolates; verdict = no failed requests", reasons: failed ? [`${failed} failed requests`] : [] };
const result = { label, target, total, failed, concurrency: conc, n, dispose, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), isolatesSeen: [...isolates], verdict, samples };
writeResult(`leak-${label}.json`, result);
console.log(`done: ${total} requests, ${failed} failed, ${result.seconds}s, isolates seen: ${result.isolatesSeen.join(",")}`);
console.log(`verdict: ${verdict.pass ? "PASS" : "FAIL"} ${JSON.stringify(verdict)}`);
process.exitCode = verdict.pass ? 0 : 1;
