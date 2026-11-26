// Correctness / latency / throughput matrix for one S10 mode.
// Local:    node scripts/matrix.mjs --local --mode ctx [--ks 2,4,8,16] [--bursts 50] [--shapes equal,uneven,mixed] [--targets worker,do-rpc,do-fetch] [--out results/x.json]
// Deployed: node scripts/matrix.mjs --url https://cfnet-s10-ctx.<domain> --mode ctx ...   (the Worker must already be deployed with S10_MODE=<mode>)
// A burst = K requests issued together; shapes: equal (all async, 100 ms), uneven (async 10..400 ms, the shortest first), mixed (half async 100 ms, half sync).
// A burst is OK when every request returns 200. Deployed stateless bursts only count when a response proves all K landed on one isolate (`arrived == K`).
// After every burst a recovery probe (one sync call, one async call) shows whether the isolate still works.
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";
import { summarize } from "@cfnet/spikes-shared/lib/measure.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const mode = arg("mode", "pump");
const ks = arg("ks", "2,4,8,16").split(",").map(Number);
const bursts = Number(arg("bursts", 50));
const shapes = arg("shapes", "equal,uneven,mixed").split(",");
const targets = arg("targets", "worker,do-rpc,do-fetch").split(",");
const port = Number(arg("port", 8810));
const route = arg("route", "async"); // managed route used for the "async" requests: async (Task.Delay + JS timer), fetch (C# awaits a host fetch)
const tag = arg("tag", ""); // appended to the mode in the DO names and the output label
const runId = Math.random().toString(36).slice(2, 7);
const local = args.includes("--local");

const early = Number(arg("early", 5));
const TMO = Number(arg("tmo", 6)); // per-request client timeout (s); a hung call otherwise only adds waiting // stop a cell after this many bursts when none was fully OK (a dead isolate only adds timeouts)
let dev;
let base = arg("url");
let client;
async function connect(fresh = false) {
  if (local) {
    if (dev && fresh) stopDev(dev);
    if (!dev || fresh) dev = await startDev({ mode, trace: arg("trace", "0"), port });
    base = dev.base;
  }
  client = await makeClient(base);
}
await connect();

function path(target, kind, ms, b, doName) {
  const q = `ms=${ms}&b=${b}${arg("xq", "")}`; // --xq "&lt=3000&ht=3000": extra query (lock timeouts) for every request
  const k = kind === "async" ? route : kind;
  if (target === "worker") return `/${k}?${q}`;
  return `/do/${doName}/${k}?${q}&via=${target === "do-rpc" ? "rpc" : "fetch"}`;
}

function shapeRequests(shape, k) {
  const reqs = [];
  for (let i = 0; i < k; i++) {
    if (shape === "equal") reqs.push({ kind: "async", ms: 100 });
    else if (shape === "uneven") reqs.push({ kind: "async", ms: i === 0 ? 10 : 20 + Math.floor((i * 380) / k) });
    else reqs.push(i % 2 === 0 ? { kind: "async", ms: 100 } : { kind: "sync", ms: 0 });
  }
  return reqs;
}

const out = { when: new Date().toISOString(), mode, route, tag, base: local ? "local cf dev" : base, bursts, runId, results: [], throughput: [] };
const sleep = (t) => new Promise((r) => setTimeout(r, t));

for (const target of targets) {
  for (const shape of shapes) {
    for (const k of ks) {
      const doName = `s10-${mode}${tag}-${runId}-${target}-${shape}-${k}`;
      if (local) await connect(true); // every cell gets a fresh cf dev: locally the Worker and its DOs share one isolate, so a wedge would leak into the next cell
      if (arg("pre", "")) await client.get(target === "worker" ? `${arg("pre")}` : `/do/${doName}${arg("pre")}${arg("pre").includes("?") ? "&" : "?"}via=fetch`); // e.g. --pre "/config?io=fetch"
      const warm = await client.get(path(target, "async", 20, "warm", doName)); // start the runtime before the first burst (cold concurrent start is measured separately)
      const row = { target, shape, k, warmStatus: warm.status, bursts: 0, countedBursts: 0, okBursts: 0, reqOk: 0, reqTotal: 0, failTexts: {}, recoveredBursts: 0, wedgedProbes: 0, isolates: new Set(), grp: { sizes: {}, maxGroup: 0, groups: 0, inGroups: 0, okInGroups: 0, unattributedFails: 0, groupBursts: 0, groupBurstsOk: 0 }, latencyAsync: [], latencySync: [], overheadAsync: [] };
      for (let n = 0; n < bursts; n++) {
        if (local && n >= early && row.okBursts === 0) { row.stoppedEarly = n; break; }
        const b = `${runId}-${target}-${shape}-${k}-${n}`;
        const reqs = shapeRequests(shape, k);
        const res = await Promise.all(reqs.map((r) => client.get(path(target, r.kind, r.ms, b, doName), { timeoutSec: TMO })));
        const oks = res.filter((r) => r.status === 200);
        for (const r of oks) if (r.json?.isolate) row.isolates.add(r.json.isolate);
        if (target === "worker" && !local) {
          // Deployed stateless: requests of one burst fan out over isolates. Group the successes by isolate; `arrived` (max over that isolate's
          // responses) is how many of the burst reached it. Groups of >= 2 are the overlapping cases; failed responses carry no isolate id, so the
          // failures that no success explains are counted separately.
          const by = new Map();
          for (const r of oks) if (r.json?.isolate) by.set(r.json.isolate, { m: Math.max(by.get(r.json.isolate)?.m ?? 0, r.json.arrived ?? 1), ok: (by.get(r.json.isolate)?.ok ?? 0) + 1 });
          const big = [...by.values()].filter((g) => g.m >= 2);
          for (const g of by.values()) { row.grp.sizes[g.m] = (row.grp.sizes[g.m] ?? 0) + 1; row.grp.maxGroup = Math.max(row.grp.maxGroup, g.m); }
          row.grp.groups += big.length;
          row.grp.inGroups += big.reduce((a, g) => a + g.m, 0);
          row.grp.okInGroups += big.reduce((a, g) => a + g.ok, 0);
          const explained = [...by.values()].reduce((a, g) => a + g.m, 0);
          row.grp.unattributedFails += Math.max(0, res.length - explained);
          if (big.length) { row.grp.groupBursts++; if (big.every((g) => g.ok === g.m)) row.grp.groupBurstsOk++; }
        }
        // FIFO check (lock modes): within one isolate, the order in which the lock was acquired follows the arrival ticket.
        {
          const byIso = new Map();
          for (const r of oks) if (r.json?.ticket != null) byIso.set(r.json.isolate, [...(byIso.get(r.json.isolate) ?? []), r.json]);
          for (const list of byIso.values()) {
            if (list.length < 2) continue;
            list.sort((a, b) => a.ticket - b.ticket);
            row.fifoChecked = (row.fifoChecked ?? 0) + 1;
            if (list.some((x, i) => i > 0 && x.acquireOrder < list[i - 1].acquireOrder)) row.fifoViolations = (row.fifoViolations ?? 0) + 1;
          }
        }
        // A burst counts when all K are proven on one isolate (always true for a DO name).
        const proven = target !== "worker" || local || oks.some((r) => r.json?.arrived === k);
        row.bursts++;
        if (proven) {
          row.countedBursts++;
          row.reqTotal += res.length;
          row.reqOk += oks.length;
          if (oks.length === res.length) row.okBursts++;
          res.forEach((r, i) => {
            if (r.status !== 200) {
              const key = (r.json?.error ?? r.text ?? `status ${r.status}`).slice(0, 90);
              row.failTexts[key] = (row.failTexts[key] ?? 0) + 1;
            } else if (reqs[i].kind === "async") {
              row.latencyAsync.push(r.ms);
              row.overheadAsync.push(r.ms - reqs[i].ms);
            } else row.latencySync.push(r.ms);
          });
        }
        if (local && arg("trace", "0") !== "0" && oks.length < res.length) {
          // keep the trace of the first failing burst (trace buffer is per isolate; local cells have a fresh one)
          const tr = await (await fetch(`${base}/trace`)).json().catch(() => null);
          if (tr) { writeFileSync(`out/matrix-failtrace-${mode}-${target}-${shape}-${k}.json`, JSON.stringify({ burst: n, responses: res.map((r) => ({ status: r.status, ms: r.ms, text: r.text, json: r.json })), trace: tr }, null, 1)); row.failTraceSaved = true; break; }
        }
        // recovery probe
        const ps = await client.get(path(target, "sync", 0, `${b}-ps`, doName), { timeoutSec: TMO });
        const pa = await client.get(path(target, "async", 20, `${b}-pa`, doName), { timeoutSec: TMO });
        if (ps.status === 200 && pa.status === 200) row.recoveredBursts++;
        else row.wedgedProbes++;
        await sleep(20);
      }
      row.isolates = [...row.isolates];
      row.latencyAsync = summarize(row.latencyAsync);
      row.latencySync = summarize(row.latencySync);
      row.overheadAsync = summarize(row.overheadAsync);
      out.results.push(row);
      console.log(`${mode} ${target} ${shape} K=${k}: bursts ok ${row.okBursts}/${row.countedBursts} (of ${row.bursts}${row.stoppedEarly ? ", stopped early" : ""}); requests ok ${row.reqOk}/${row.reqTotal}; recovered ${row.recoveredBursts}/${row.bursts}; async p50/p95 ${row.latencyAsync.p50}/${row.latencyAsync.p95} ms; isolates ${row.isolates.length}${row.fifoChecked ? `; FIFO violations ${row.fifoViolations ?? 0}/${row.fifoChecked}` : ""}${local || target !== "worker" ? "" : `; overlap groups ${row.grp.groups} (${row.grp.okInGroups}/${row.grp.inGroups} ok, max ${row.grp.maxGroup}, sizes ${JSON.stringify(row.grp.sizes)}), unexplained fails ${row.grp.unattributedFails}`}${Object.keys(row.failTexts).length ? "; fails " + JSON.stringify(row.failTexts) : ""}`);
    }
  }
}

// Throughput: N requests at concurrency C against one isolate (async 50 ms, and sync), closed loop.
async function throughput(target, kind, c, n) {
  const doName = `s10-${mode}-${runId}-tp-${target}-${kind}`;
  if (local) await connect(true);
  await client.get(path(target, "async", 20, "warm", doName));
  let issued = 0, ok = 0, fail = 0;
  const lat = [];
  const t0 = performance.now();
  await Promise.all(Array.from({ length: c }, async () => {
    while (issued < n) {
      issued++;
      const r = await client.get(path(target, kind, 50, `tp${issued}`, doName), { timeoutSec: TMO });
      if (r.status === 200) { ok++; lat.push(r.ms); } else fail++;
    }
  }));
  const sec = (performance.now() - t0) / 1000;
  const row = { target, kind, concurrency: c, n, ok, fail, seconds: Number(sec.toFixed(2)), reqPerSec: Number((ok / sec).toFixed(1)), latency: summarize(lat) };
  out.throughput.push(row);
  console.log(`${mode} throughput ${target} ${kind} C=${c}: ${row.reqPerSec} req/s ok ${ok} fail ${fail} p50/p95 ${row.latency.p50}/${row.latency.p95} ms`);
}
if (args.includes("--throughput")) {
  for (const target of targets) {
    for (const [kind, c] of [["async", 1], ["async", 4], ["async", 16], ["sync", 16]]) await throughput(target, kind, c, Number(arg("tp-n", 160)));
  }
}

if (local && arg("lockstats")) {
  // counters of the last cell's isolate (use with a single cell): lock stats and the managed re-entrancy counter
  const info = await (await fetch(`${base}/info`)).json().catch(() => null);
  if (info) writeFileSync(arg("lockstats"), JSON.stringify({ when: new Date().toISOString(), mode, managed: info.managed, lock: { stats: info.lock.stats, held: info.lock.held, suspect: info.lock.suspect }, requests: info.requests }, null, 1) + "\n");
}
if (dev) stopDev(dev);
const file = arg("out");
if (file) writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
