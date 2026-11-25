// S2 cold-start harness.
//
//   node scripts/cold.mjs hello  [--runs 10] [--label L]            (a) stateless Worker, fresh version per run
//   node scripts/cold.mjs orders [--runs 12] [--label L]            Orders reference first request (D1 + C# STJ); build with --variant orders
//   node scripts/cold.mjs js | dojs   controls: the same bundle answering WITHOUT starting .NET (stateless / plain Durable Object)
//   node scripts/cold.mjs chain  [--runs 10] [--mode rpc|fetch]      (c) Worker -> DO, fresh version AND fresh DO name per run
//   node scripts/cold.mjs do     [--runs 10] [--mode rpc|fetch]      (b) DO activation: one deploy, fresh DO name per run, Worker warm
//   node scripts/cold.mjs pump   [--runs 3] [--pump none|waituntil|await] [--mode rpc|fetch]   DO timer-pump verification
//   node scripts/cold.mjs wasync [--runs 1] [--wpump none|waituntil|await] [--n 6]   Worker-side pump check: n sequential async C# requests
//   (pump also takes --sep: every async DO call is its own HTTP request instead of a loop inside one Worker request)
//   common: --no-deploy (reuse what is deployed), --warm 10 (requests per run), --hint <wnam|enam|weur|eeur|apac|oc|afr|me>
//
// Per run: (1) `cf deploy` uploads a fresh version (a new version runs in a new isolate) [hello, chain, once for do];
// (2) the first request goes through the Access service token; (3) requests 2..N follow on the same Worker/DO;
// (4) after all runs the platform numbers (CPU time, wall time per invocation) are read from Workers Logs by the
// run's `rid` / the DO's id. External numbers (curl) and platform numbers are stored side by side and labelled.
// Output: results/<scenario>-<label>.json (small, sanitised).
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv, spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { digest } from "./digest.mjs";
import { queryInvocationEvents, resolveHost, summarize, timedCurl } from "@cfnet/spikes-shared/lib/measure.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const scenario = argv[0];
const opt = (name, dflt) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : dflt);
const flag = (name) => argv.includes(`--${name}`);
if (!["hello", "orders", "js", "chain", "do", "dojs", "pump", "wasync"].includes(scenario)) {
  console.error("usage: node scripts/cold.mjs <hello|orders|js|chain|do|dojs|pump|wasync> [--runs N] [--mode rpc|fetch] [--label L] [--no-deploy] [--warm N] [--pump none|waituntil|await]");
  process.exit(2);
}
const runs = Number(opt("runs", scenario === "pump" ? 3 : 10));
const mode = opt("mode", "rpc");
const warmCount = Number(opt("warm", 10));
const worker = spikeWorkerName("cfnet-s2");
const host = spikeHostname(worker);
const variantSuffix = worker === "cfnet-s2" ? "" : worker.slice("cfnet-s2".length); // e.g. "-use" for SPIKE_WORKER=cfnet-s2-use
const label = opt("label", scenario === "do" || scenario === "chain" ? `${mode}` : "default") + variantSuffix;
const stamp = Date.now().toString(36);
const startedAt = Date.now();

/** `cf deploy`: a new Worker version every time (new isolate). Returns what the deploy printed that we need. */
function deploy(message) {
  const t = Date.now();
  const r = spawnSync("cf", ["deploy", "--message", message], { encoding: "utf8" });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  if (r.status !== 0) throw new Error(`cf deploy failed (${r.status}): ${out.slice(-600)}`);
  const num = (re) => Number(re.exec(out)?.[1]);
  return {
    versionId: /Current Version ID:\s*(\S+)/.exec(out)?.[1] ?? null,
    startupTimeMs: num(/Worker Startup Time:\s*(\d+)\s*ms/),
    uploadRawKiB: num(/Total Upload:\s*([\d.]+)\s*KiB/),
    uploadGzipKiB: num(/gzip:\s*([\d.]+)\s*KiB/),
    deployWallMs: Date.now() - t,
  };
}

const ip = await resolveHost(host);
if (!ip) throw new Error(`cannot resolve ${host} yet`);

function call(path, maxTimeSec = 60) {
  const r = timedCurl(host, ip, path, { maxTimeSec });
  let json = null;
  try {
    json = JSON.parse(r.body);
  } catch {
    /* keep body text */
  }
  return { path, status: r.timings?.status ?? 0, external: r.timings, cfRay: r.cfRay, json, bodyText: json ? undefined : r.body.slice(0, 300), curlExit: r.curlExit };
}

const hintQ = opt("hint") ? `&hint=${opt("hint")}` : "";
const q = (rid, name, extra = "") => `rid=${rid}&name=${name}&mode=${mode}${hintQ}${extra}`;
const records = [];

async function oneRun(i, shared) {
  const base = `${scenario}-${stamp}-${i}`;
  const name = `${base}`;
  const rec = { run: i, rid: base, doName: name, requests: [] };
  if (scenario === "hello" || scenario === "orders" || scenario === "js" || scenario === "chain") {
    rec.deploy = deploy(`s2 ${scenario} run ${i}`);
    await sleep(Number(opt("settle", 1500))); // let the new version take over the route before the measured request (--settle ms; larger bundles need longer)
  } else {
    rec.deploy = shared.deploy;
  }
  const route = scenario; // hello | js | chain | do | dojs are all routes of the Worker
  for (let k = 1; k <= warmCount; k++) {
    const rid = k === 1 ? base : `${base}-w${k}`;
    const memory = (k === 2 ? "&mem=1" : "") + (k === 3 ? "&where=1" : "");
    const res = call(`/${route}?${q(rid, name, memory)}`);
    rec.requests.push({ k, rid, ...res });
    if (res.status !== 200) {
      console.log(`  run ${i} request ${k}: HTTP ${res.status} ${res.bodyText ?? JSON.stringify(res.json)?.slice(0, 200)}`);
      if (k === 1) break;
    }
  }
  const first = rec.requests[0];
  console.log(
    `run ${i}: HTTP ${first.status} ext ttfb ${first.external?.ttfbMs} ms (after TLS ${first.external?.ttfbAfterTlsMs}), total ${first.external?.totalMs} ms; ` +
      `worker isolate request #${first.json?.isolateRequest} first=${first.json?.firstRequestInIsolate}` +
      (first.json?.do ? `; DO isolate request #${first.json.do.isolateRequest} firstCall=${first.json.do.firstCallOnInstance}` : "") +
      (rec.deploy?.versionId ? ` version ${rec.deploy.versionId.slice(0, 8)}` : ""),
  );
  return rec;
}

/** Worker-side check: n sequential requests that each await a .NET timer inside the Worker's own runtime. */
async function wasyncRuns() {
  const wpump = opt("wpump", "waituntil");
  const n = Number(opt("n", 6));
  const out = [];
  for (let i = 1; i <= runs; i++) {
    if (!flag("no-deploy")) { deploy(`s2 wasync ${wpump} ${i}`); await sleep(1500); }
    const results = [];
    for (let k = 1; k <= n; k++) {
      const r = call(`/async?rid=wasync-${stamp}-${i}-${k}&wpump=${wpump}&ms=10`, 20);
      results.push({ call: k, status: r.status, isolateRequest: r.json?.isolateRequest, ok: r.status === 200, ms: r.external?.totalMs, error: r.status === 200 ? undefined : (r.bodyText ?? r.json?.error ?? `curl exit ${r.curlExit}`)?.slice(0, 160) });
      if (r.status !== 200) break;
    }
    console.log(`wasync wpump=${wpump} run ${i}: ${results.filter((r) => r.ok).length}/${n} answered; ${results.find((r) => !r.ok)?.error ?? "no failure"}`);
    out.push({ run: i, results });
  }
  return { wpump, runs: out };
}

async function pumpRuns() {
  const pump = opt("pump", "none");
  const out = [];
  for (let i = 1; i <= runs; i++) {
    const rid = `pump-${stamp}-${i}`;
    if (flag("sep")) {
      // every call is its own HTTP request (separate Worker invocation, separate DO invocation, real gaps in between)
      const results = [];
      for (let k = 1; k <= Number(opt("n", 6)); k++) {
        const r = call(`/do?rid=${rid}-${k}&name=${rid}&mode=${mode}&pump=${pump}&asyncMs=10`, 20);
        results.push({ call: k, ok: r.status === 200, status: r.status, value: r.json?.do?.value, error: r.status === 200 ? undefined : (r.bodyText ?? r.json?.error)?.slice(0, 160) });
        if (r.status !== 200) break;
      }
      console.log(`pump=${pump} mode=${mode} sep run ${i}: ${results.filter((r) => r.ok).length}/${opt("n", 6)} answered; ${results.find((r) => !r.ok)?.error ?? "no failure"}`);
      out.push({ run: i, rid, sep: true, results });
      continue;
    }
    const res = call(`/pump?rid=${rid}&name=${rid}&mode=${mode}&pump=${pump}&wpump=${opt("wpump", "waituntil")}&n=${opt("n", 6)}&asyncMs=${opt("asyncMs", 10)}&timeoutMs=${opt("timeoutMs", 8000)}`);
    const results = res.json?.results ?? [];
    const okCount = results.filter((r) => r.ok).length;
    console.log(`pump=${pump} mode=${mode} run ${i}: ${okCount}/${opt("n", 6)} sequential async calls answered; ${results.find((r) => !r.ok)?.error ?? "no failure"}`);
    out.push({ run: i, rid, status: res.status, results, error: res.json?.error ?? res.bodyText });
  }
  return { pump, mode, runs: out };
}

// ---------------------------------------------------------------- platform numbers
const pick = (e) => e && { cpuTimeMs: e.cpuTimeMs, wallTimeMs: e.wallTimeMs, outcome: e.outcome, eventType: e.eventType, scriptVersion: e.scriptVersion, rayId: e.rayId, requestId: e.requestId, timestamp: e.timestamp };

async function attachPlatform(recs) {
  const want = (r) => r.requests.map((x) => x.rid);
  const missing = (events) => recs.flatMap(want).filter((rid) => !events.some((e) => e.rid === rid && e.executionModel === "stateless"));
  let events = [];
  for (let attempt = 0; attempt < 16; attempt++) {
    events = await queryInvocationEvents(worker, startedAt - 60_000, Date.now() + 60_000);
    const m = missing(events);
    console.log(`platform events: ${events.length} fetched, ${m.length} request(s) not yet in Workers Logs`);
    if (!m.length) break;
    await sleep(15_000);
  }
  for (const r of recs) {
    const doId = r.requests[0]?.json?.do?.doId;
    r.doId = doId ?? null;
    const doEvents = doId ? events.filter((e) => e.executionModel === "durableObject" && e.durableObjectId === doId).sort((a, b) => a.timestamp - b.timestamp) : [];
    for (const x of r.requests) {
      x.platform = { worker: pick(events.find((e) => e.executionModel === "stateless" && e.eventType === "fetch" && e.rid === x.rid)) ?? null };
    }
    r.platformDo = doEvents.map(pick);
  }
}

// ---------------------------------------------------------------- main
let shared = {};
let doc;
if (scenario === "wasync") {
  doc = await wasyncRuns();
} else if (scenario === "pump") {
  doc = await pumpRuns();
} else {
  if (scenario === "do" || scenario === "dojs") {
    if (!flag("no-deploy")) shared.deploy = deploy("s2 do scenario");
    await sleep(2000);
    // Warm the Worker isolate with an unrelated DO name (not measured).
    for (let w = 0; w < 3; w++) call(`/${scenario}?rid=warmup-${stamp}-${w}&name=warmup-${stamp}-${w}&mode=${mode}${hintQ}`);
  }
  for (let i = 1; i <= runs; i++) records.push(await oneRun(i, shared));
  await attachPlatform(records);

  doc = {
    scenario,
    label,
    mode,
    worker,
    generatedAt: new Date().toISOString(),
    note: "platform = Workers Logs invocation events (ms, integer resolution); ext = curl from the harness machine (external, includes WARP/Access/TLS)",
    ...digest(scenario, records),
    runs: records,
  };
  console.log(JSON.stringify(doc.summary, null, 1));
}

mkdirSync("results", { recursive: true });
const file = scenario === "pump" ? `results/pump-do-${opt("pump", "none")}-${mode}${flag("sep") ? "-sep" : ""}.json` : scenario === "wasync" ? `results/pump-worker-${opt("wpump", "waituntil")}.json` : `results/${scenario}-${label}.json`;
writeFileSync(file, JSON.stringify(doc, null, 1) + "\n");
console.log(`wrote ${file}`);
