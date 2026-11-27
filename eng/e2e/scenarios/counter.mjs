// The P3 deployed Counter leg (spec §20.2 P3 exit, §14): ET-DO-LIFECYCLE (RPC, state across requests and across a new version, a deployed alarm, the
// CFW:<reason>: error mapping, init once per activation), PT-COLD-DO and PT-COLD-CHAIN (fresh version per measurement, platform CPU and wall from Workers
// Logs, §5.2 budgets) and the deployed WT-ASYNC-NEST smoke (DEC-73). Resources: Worker cfw-e2e-<runid>-counter with its Access app and policy (created
// before the deploy) and the Durable Object classes and migrations the Worker declares. Teardown: Worker (removes its namespaces), Access; verified by name.
import { Agent } from "node:https";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BUDGETS, REFERENCE } from "../../lib/budgets.mjs";
import { accessThenDeploy, cfDeploy, predeployStamp, publishSample, scanWranglerBundle, versionStartupTime } from "../lib/deploy.mjs";
import { COUNTER_DIR, RESULTS_DIR, RUNS_DIR, hostnameFor, loadRepoEnv } from "../lib/env.mjs";
import { httpsRequest, waitFor } from "../lib/http.mjs";
import { describeIdentity, failureIdentity, queryInvocationEvents, resolveHost, summarize } from "../lib/measure.mjs";
import { RunManifest, namesFor, newRunId } from "../lib/run.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";
import { listAll } from "../lib/verify.mjs";

/** IMP-78 budgets: the CPU of a cold DO activation and of a cold chain is <= 15 s; HTTP and DO wall time have no gate (measured and reported; the S2-derived 310 / 510 ms and 760 / 960 ms are `reference` only). */
export const DO_COLD_BUDGET = { cpuMs: BUDGETS.coldCpuMs, wallMs: null, reference: { cpuMs: REFERENCE.coldCpuMs.doActivation, wallMs: REFERENCE.coldWallMs.doActivation } };
export const CHAIN_COLD_BUDGET = { cpuMs: BUDGETS.coldCpuMs, wallMs: null, reference: { cpuMs: REFERENCE.coldCpuMs.chain, wallMs: REFERENCE.coldWallMs.chain } };
const NEST_URL = "https://cloudflare.com/cdn-cgi/trace";

/** @param {{ coldRuns?: number, bursts?: number, ks?: number[], kinds?: string[], log?: (l: string) => void }} [o] `kinds`: which cold measurements to run (default both) */
export async function counterLeg({ coldRuns = 10, bursts = 50, ks = [8, 16], kinds = ["do", "chain"], publishArgs = /** @type {string[]} */ ([]), log = console.log } = {}) {
  loadRepoEnv();
  const runId = newRunId();
  const run = RunManifest.create(runId, RUNS_DIR, namesFor(runId, hostnameFor, "counter"));
  const names = run.names;
  log(`== P3 deployed counter leg, run ${runId}: worker ${names.worker} on ${names.host}`);
  /** @type {Record<string, any>} */
  const result = { runId, worker: names.worker, host: names.host, startedAt: new Date().toISOString(), steps: {} };
  /** @type {unknown} */
  let failure = null;
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  const stamp = Date.now().toString(36);
  try {
    result.steps.publish = { ...(await publishSample(log, COUNTER_DIR, publishArgs)), publishArgs };
    result.steps.bundleScan = await scanWranglerBundle("11.0.0", log, COUNTER_DIR);
    if (result.steps.bundleScan.unreviewed !== 0) throw new Error("the Wrangler bundle has unreviewed cfw-scan findings");
    result.steps.predeploy = await predeployStamp(log, COUNTER_DIR);
    const token = await requireServiceToken();

    const deploy = await accessThenDeploy(run, token.id, `e2e ${runId} counter`, log, { dir: COUNTER_DIR });
    const reported = await versionStartupTime(names.worker, COUNTER_DIR);
    result.steps.deploy = { versionId: deploy.versionId, startupTimeMs: deploy.startupTimeMs, versionReportedStartupTimeMs: reported.startupTimeMs, uploadRawKiB: deploy.uploadRawKiB, uploadGzipKiB: deploy.uploadGzipKiB };
    const namespaces = (await listAll()).doNamespaces;
    result.steps.deploy.namespacesAfterDeploy = namespaces.items.filter((x) => x.script === names.worker).map((x) => ({ class: x.class ?? x.name, sqlite: x.use_sqlite ?? null }));
    log(`durable object namespaces of the script after the deploy: ${JSON.stringify(result.steps.deploy.namespacesAfterDeploy)}`);

    const ip = async () => resolveHost(names.host);
    /** @param {string} path @param {string} [method] */
    const call = async (path, method = "GET") => httpsRequest({ host: names.host, ip: await ip(), path, method, token, timeoutMs: 90000 }).catch((e) => ({ status: 0, body: String(e), headers: /** @type {Record<string, any>} */ ({}), ms: NaN, ttfbMs: NaN }));
    const anon = await waitFor(async () => httpsRequest({ host: names.host, ip: await ip(), path: "/counter/x", timeoutMs: 30000 }), (r) => r.status === 302 || r.status === 403, { tries: 40, delayMs: 5000 });
    log(`unauthenticated: HTTP ${anon.status ?? anon.error}`);
    await waitFor(() => call("/counter/ready"), (r) => r.status === 200, { tries: 24, delayMs: 5000 });

    // ---- ET-DO-LIFECYCLE ----
    const life = `life-${stamp}`;
    /** @type {{ name: string, ok: boolean, detail: string }[]} */
    const checks = [];
    const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail) => {
      checks.push({ name, ok, detail });
      log(`  ${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
    };
    const inc1 = await call(`/counter/${life}/increment?by=5`, "POST");
    const inc2 = await call(`/counter/${life}/increment?by=2`, "POST");
    const got = await call(`/counter/${life}`);
    check("RPC increment and get through the Worker", inc1.body === "5" && inc2.body === "7" && got.body === "7", `${inc1.body}, ${inc2.body}, get ${got.body}`);
    const stats = await call(`/counter/${life}/stats`);
    check("the object's own fetch answers", stats.status === 200 && /"count"\s*:\s*7\b/i.test(stats.body), stats.body.slice(0, 80));

    const initName = `init-${stamp}`;
    const burst = await Promise.all(Array.from({ length: 10 }, () => call(`/counter/${initName}/increment`, "POST")));
    const initInfo = (await call(`/counter/${initName}/info`)).body.split(",").map(Number);
    check("OnInitAsync runs once per activation (10 concurrent first requests)", burst.every((r) => r.status === 200) && initInfo[2] === 1 && Number((await call(`/counter/${initName}`)).body) === 10, `inits ${initInfo[2]}, count ${(await call(`/counter/${initName}`)).body}`);
    const initsBefore = Number((await call(`/counter/${life}/info`)).body.split(",")[2]);

    const failPlain = await call(`/fail-reason/${life}?message=${encodeURIComponent("plain failure")}`);
    const failReason = await call(`/fail-reason/${life}?message=${encodeURIComponent("CFW:overloaded: slow down")}`);
    check("a DO method error carries its message; a CFW:<reason>: message maps to Reason", failPlain.status === 502 && failPlain.headers["x-cfw-reason"] === "none" && /plain failure/.test(failPlain.body) && failReason.headers["x-cfw-reason"] === "overloaded", `plain ${failPlain.status}/${failPlain.headers["x-cfw-reason"]}, mapped reason ${failReason.headers["x-cfw-reason"]}: ${failReason.body.slice(0, 60)}`);

    const alarmName = `alarm-${stamp}`;
    await call(`/counter/${alarmName}/increment?by=9`, "POST");
    const alarmSet = await call(`/counter/${alarmName}/alarm?ms=2000`, "POST");
    const alarmStarted = Date.now();
    const fired = await waitFor(async () => call(`/counter/${alarmName}/info`), (r) => r.status === 200 && Number(r.body.split(",")[0]) >= 1, { tries: 30, delayMs: 3000 });
    const firedAfterMs = Date.now() - alarmStarted;
    await sleep(5000);
    const alarmInfo = (await call(`/counter/${alarmName}/info`)).body.split(",").map(Number);
    check("the alarm fires deployed, once, and resets the count", alarmSet.status === 204 && fired.status === 200 && alarmInfo[0] === 1 && alarmInfo[1] === -1 && (await call(`/counter/${alarmName}`)).body === "0", `fired after about ${Math.round(firedAfterMs / 1000)} s (polled), alarms ${alarmInfo[0]}, pending ${alarmInfo[1]}`);

    const redeploy = await cfDeploy(run, `e2e ${runId} counter second version`, { dir: COUNTER_DIR });
    log(`new version deployed: ${String(redeploy.versionId).slice(0, 8)} (was ${String(deploy.versionId).slice(0, 8)})`);
    await sleep(3000);
    const afterDeploy = await waitFor(() => call(`/counter/${life}`), (r) => r.status === 200, { tries: 12, delayMs: 5000 });
    const initsAfter = Number((await call(`/counter/${life}/info`)).body.split(",")[2]);
    const incAfter = await call(`/counter/${life}/increment?by=1`, "POST");
    check("state persists across a new version deploy (count kept, the object re-initialised once)", redeploy.versionId !== deploy.versionId && afterDeploy.body === "7" && incAfter.body === "8" && initsAfter === initsBefore + 1, `count ${afterDeploy.body} then ${incAfter.body}, inits ${initsBefore} → ${initsAfter}`);
    result.steps.lifecycle = { ok: checks.every((c) => c.ok), checks, alarmFiredAfterSeconds: Math.round(firedAfterMs / 1000) };
    if (!result.steps.lifecycle.ok) throw new Error("ET-DO-LIFECYCLE checks failed");

    // ---- deployed WT-ASYNC-NEST smoke ----
    result.steps.nest = await nestedBursts({ names, token, ks, bursts, stamp, log });
    if (!result.steps.nest.ok) throw new Error("the nested-call bursts had failures");

    // ---- PT-COLD-DO and PT-COLD-CHAIN ----
    if (kinds.includes("do")) result.steps.coldDo = await measureCold({ kind: "do", run, runId, stamp, token, runs: coldRuns, log });
    if (kinds.includes("chain")) result.steps.coldChain = await measureCold({ kind: "chain", run, runId, stamp, token, runs: coldRuns, log });
  } catch (e) {
    failure = e;
    result.failure = sanitize(String(/** @type {any} */ (e)?.stack ?? e).split("\n").slice(0, 8).join("\n"));
    log(`!!! leg failed: ${String(e)}`);
  } finally {
    try {
      teardown = await teardownRun(run, { log });
    } catch (e) {
      log(`!!! teardown threw: ${String(e)}`);
      teardown = { ok: false, lines: [String(e)] };
    }
    result.teardown = { ok: teardown.ok, verify: teardown.lines };
    result.finishedAt = new Date().toISOString();
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `p3-counter-${runId}.json`);
    writeFileSync(file, sanitize(JSON.stringify(result, null, 2)) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !failure && teardown.ok, result };
}

/** Bursts of K simultaneous Worker → Durable Object → awaited fetch calls; counts failures, lock-reentry answers and Worker/DO pairs on one isolate. */
async function nestedBursts({ names, token, ks, bursts, stamp, log }) {
  const ip = await resolveHost(names.host);
  /** @type {any[]} */
  const cells = [];
  for (const k of ks) {
    const agent = new Agent({ keepAlive: true, maxSockets: k });
    let failures = 0;
    let reentry = 0;
    let colocated = 0;
    let pairs = 0;
    const samples = [];
    const doIsolates = new Set();
    for (let b = 0; b < bursts; b++) {
      const replies = await Promise.all(
        Array.from({ length: k }, (_, i) =>
          httpsRequest({ host: names.host, ip, path: `/nest-iso/nb-${stamp}-${k}-${i}?url=${encodeURIComponent(NEST_URL)}`, token, timeoutMs: 90000, agent }).catch((e) => ({ status: 0, body: String(e), headers: /** @type {Record<string, any>} */ ({}), ms: NaN, ttfbMs: NaN })),
        ),
      );
      for (const r of replies) {
        const [status, doIsolate] = String(r.body).split("|");
        if (r.headers["x-cfw-reason"] === "lock-reentry") reentry++;
        if (r.status !== 200 || status !== "200") {
          failures++;
          if (samples.length < 5) samples.push({ burst: b, status: r.status, reason: r.headers["x-cfw-reason"] ?? null, body: String(r.body).slice(0, 100) });
          continue;
        }
        pairs++;
        doIsolates.add(doIsolate);
        if (doIsolate === r.headers["x-isolate"]) colocated++;
      }
    }
    agent.destroy();
    log(`deployed nested burst K=${k}: ${bursts} bursts, ${k * bursts} requests, ${failures} failed, ${reentry} lock-reentry, ${colocated}/${pairs} Worker/DO pairs on the same isolate, ${doIsolates.size} distinct DO isolates`);
    cells.push({ k, bursts, requests: k * bursts, failures, lockReentry503: reentry, pairs, colocatedPairs: colocated, distinctDoIsolates: doIsolates.size, failureSamples: samples });
  }
  return { scenario: "WT-ASYNC-NEST deployed smoke (Worker → DO → awaited fetch)", cells, colocatedPairsTotal: cells.reduce((a, c) => a + c.colocatedPairs, 0), lockReentryTotal: cells.reduce((a, c) => a + c.lockReentry503, 0), ok: cells.every((c) => c.failures === 0) };
}

/**
 * Cold measurements: per run a new version (`cf deploy --message`), one first request with a fresh object name, then the platform's CPU and wall time
 * from Workers Logs. `do`: Worker → DO. `chain`: the spec's chain, a cold Worker and one cold DO (depth 0), the sum of the Worker and the DO first-RPC CPU. Valid runs: first request of a fresh Worker isolate and a fresh activation.
 * @param {{ kind: "do" | "chain", run: RunManifest, runId: string, stamp: string, token: { clientId: string, clientSecret: string }, runs: number, log: (l: string) => void }} o
 */
async function measureCold({ kind, run, runId, stamp, token, runs, log }) {
  const { worker, host } = run.names;
  const budget = kind === "do" ? DO_COLD_BUDGET : CHAIN_COLD_BUDGET;
  const label = kind === "do" ? "PT-COLD-DO" : "PT-COLD-CHAIN";
  const startedAt = Date.now();
  /** @type {any[]} */
  const records = [];
  let valid = 0;
  for (let i = 1; i <= runs + 6 && valid < runs; i++) {
    const rid = `${kind}-${stamp}-${i}`;
    const name = `${kind}${stamp}x${i}`;
    // A `cf deploy` that hangs (the 10 min cap of cfDeploy) is retried once: it is the CLI or the platform, not the measurement.
    const deploy = await cfDeploy(run, `${label} ${runId} run ${i}`, { dir: COUNTER_DIR }).catch((e) => {
      if (!/timed out/.test(String(e))) throw e;
      log(`${label} run ${i}: cf deploy timed out; retrying once`);
      return cfDeploy(run, `${label} ${runId} run ${i} (retry)`, { dir: COUNTER_DIR });
    });
    await sleep(1500);
    const ip = await resolveHost(host);
    const path = kind === "do" ? `/cold/${name}?rid=${rid}` : `/chain-cold/${name}?depth=0&rid=${rid}`;
    const first = await httpsRequest({ host, ip, path, token, timeoutMs: 90000 }).catch((e) => ({ status: 0, body: String(e), headers: /** @type {Record<string, any>} */ ({}), ms: NaN, ttfbMs: NaN }));
    const workerFresh = String(first.headers["x-isolate-request"] ?? "") === "1";
    const [doIsolate, doActivation] = String(first.headers["x-do-isolate"] ?? "|").split("|");
    const doIds = kind === "do" ? [String(first.headers["x-do-id"] ?? "")] : String(first.headers["x-do-ids"] ?? "").split(",").slice(0, 1).filter(Boolean);
    const freshActivation = kind === "do" ? doActivation === "1" : true;
    const rec = { run: i, rid, versionId: deploy.versionId, startupTimeMs: deploy.startupTimeMs, status: first.status, workerFresh, freshActivation, sameIsolate: kind === "do" ? doIsolate === String(first.headers["x-isolate"]) : null, doIds, externalMs: Math.round(first.ms) };
    if (rec.status !== 200) {
      rec.identity = failureIdentity(first);
      log(`${label} run ${i}: ${describeIdentity(rec.identity)}`);
    }
    records.push(rec);
    const countsAsValid = rec.status === 200 && workerFresh && freshActivation;
    if (countsAsValid) valid++;
    log(`${label} run ${i}: HTTP ${rec.status}, Worker isolate fresh ${workerFresh}, fresh activation ${freshActivation}, same isolate ${rec.sameIsolate}, external ${rec.externalMs} ms${countsAsValid ? "" : " (excluded)"}`);
  }

  const wanted = records.filter((r) => r.status === 200);
  /** @type {Awaited<ReturnType<typeof queryInvocationEvents>>} */
  let events = [];
  const complete = () => wanted.every((r) => events.some((e) => e.rid === r.rid && e.executionModel !== "durableObject") && r.doIds.every((id) => events.some((e) => e.durableObjectId === id)));
  const deadline = Date.now() + 8 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(20000);
    events = await queryInvocationEvents(worker, startedAt - 60000, Date.now() + 60000);
    const have = wanted.filter((r) => events.some((e) => e.rid === r.rid && e.executionModel !== "durableObject")).length;
    const haveDo = wanted.filter((r) => r.doIds.every((id) => events.some((e) => e.durableObjectId === id))).length;
    log(`workers logs: ${have}/${wanted.length} Worker events, ${haveDo}/${wanted.length} with every Durable Object event visible`);
    if (complete()) break;
  }
  for (const r of records) {
    const w = events.find((x) => x.rid === r.rid && x.executionModel !== "durableObject");
    const dos = events.filter((x) => x.executionModel === "durableObject" && r.doIds.includes(x.durableObjectId));
    r.worker = w ? { cpuMs: w.cpuTimeMs, wallMs: w.wallTimeMs, colo: w.colo, scriptVersion: w.scriptVersion, outcome: w.outcome } : null;
    r.versionMatches = w ? w.scriptVersion === r.versionId : null;
    // PT-COLD-DO / PT-COLD-CHAIN measure the FIRST RPC of each object only (spec §14): per object the first invocation event that has a CPU time.
    /** @type {typeof dos} */
    const firsts = r.doIds.flatMap((/** @type {string} */ id) => dos.filter((x) => x.durableObjectId === id && Number.isFinite(x.cpuTimeMs)).sort((a, b) => a.timestamp - b.timestamp).slice(0, 1));
    // Every event of the objects, selected or discarded, so the choice of the first CPU-bearing event can be audited from the results file.
    r.doEventsAll = [...dos].sort((a, b) => a.timestamp - b.timestamp).map((x) => ({ id: x.durableObjectId, at: x.timestamp, type: x.eventType, rpc: x.rpcMethod, outcome: x.outcome ?? null, cpuMs: Number.isFinite(x.cpuTimeMs) ? x.cpuTimeMs : null, wallMs: Number.isFinite(x.wallTimeMs) ? x.wallTimeMs : null, selected: firsts.includes(x) }));
    r.doEvents = firsts.map((x) => ({ id: x.durableObjectId, type: x.eventType, rpc: x.rpcMethod, cpuMs: x.cpuTimeMs, wallMs: x.wallTimeMs, at: x.timestamp }));
    r.doCpuMs = firsts.reduce((a, x) => a + (x.cpuTimeMs ?? 0), 0);
    r.totalCpuMs = (w?.cpuTimeMs ?? NaN) + r.doCpuMs;
  }
  const used = records.filter((r) => r.status === 200 && r.workerFresh && r.freshActivation && r.worker && r.versionMatches && r.doEvents.length >= 1);
  const cpu = summarize(used.map((r) => (kind === "do" ? r.doCpuMs : r.totalCpuMs)));
  const totalCpu = summarize(used.map((r) => r.totalCpuMs));
  const workerCpu = summarize(used.map((r) => r.worker.cpuMs));
  const wall = summarize(used.map((r) => r.worker.wallMs));
  const excluded = records.filter((r) => !used.includes(r)).map((r) => ({ run: r.run, why: r.status !== 200 ? `HTTP ${r.status}` : !r.workerFresh ? "Worker isolate not fresh" : !r.freshActivation ? "not a fresh activation" : !r.worker ? "no Worker event" : !r.versionMatches ? "answered by another version" : "Durable Object events missing" }));
  const sampleRaw = used.length ? null : events.find((e) => e.executionModel === "durableObject")?.rawWorkers ?? null;
  const verdict = {
    cpuP95WithinBudget: cpu.p95 !== null && cpu.p95 <= budget.cpuMs,
    cpuMaxWithinBudget: cpu.max !== null && cpu.max <= budget.cpuMs,
  };
  const cpuWhat = kind === "do" ? "the first RPC event's CPU of the Durable Object" : "Worker + the Durable Object's first RPC CPU";
  log(`${label}: n=${used.length} valid; ${cpuWhat} p50 ${cpu.p50} / p95 ${cpu.p95} / max ${cpu.max} ms (budget ${budget.cpuMs}); Worker wall p50 ${wall.p50} / p95 ${wall.p95} / max ${wall.max} ms (reported, no gate); Worker-only CPU p50 ${workerCpu.p50}, all-invocation CPU p50 ${totalCpu.p50} / max ${totalCpu.max}`);
  if (sampleRaw) log(`no Durable Object events matched; a DO event looks like: ${JSON.stringify(sampleRaw).slice(0, 700)}`);
  return {
    scenario: label,
    budget,
    n: used.length,
    cpuBasis: cpuWhat,
    cpu,
    wall,
    workerCpu,
    totalCpu,
    external: summarize(used.map((r) => r.externalMs)),
    sameIsolateRuns: kind === "do" ? used.filter((r) => r.sameIsolate).length : null,
    colos: [...new Set(used.map((r) => r.worker.colo).filter(Boolean))],
    vantage: "one client (this Mac), one network path; the spec asks for >= 2 regions, which cannot be produced from here",
    verdict,
    excluded,
    runs: records.map((r) => ({ run: r.run, status: r.status, workerFresh: r.workerFresh, freshActivation: r.freshActivation, sameIsolate: r.sameIsolate, externalMs: r.externalMs, workerCpuMs: r.worker?.cpuMs ?? null, workerWallMs: r.worker?.wallMs ?? null, doCpuMs: r.doCpuMs, totalCpuMs: r.totalCpuMs, doEvents: r.doEvents, doEventsAll: r.doEventsAll, colo: r.worker?.colo ?? null, versionMatches: r.versionMatches })),
    ...(sampleRaw ? { sampleDoEvent: sampleRaw } : {}),
  };
}
