// The DO cold-start A/B (IMP-54 diagnosis): the same measurement (platform CPU and wall per invocation from Workers Logs, one vantage) of
//   spike    the S2 spike's staged Worker and Counter (baseline, through lib/spike-adapter.mjs; the spike is not edited)
//   perfdo   samples/PerfDo: minimal product Durable Objects (min, minasync, mininit, minsql)
//   counter  samples/Counter (route /do-first)
// A plan item is `<mode>:<kind>[:<runs>]`: `version` deploys a fresh version per run (Worker cold, Durable Object cold: PT-COLD-DO as the leg defines it),
// `name` deploys once, warms the Worker, then uses a fresh object name per run (the spike's method for "DO activation, Worker warm").
// The activation number is the FIRST invocation event with a CPU time of the object (the first RPC); later events of the object are warm calls.
import { setTimeout as sleep } from "node:timers/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accessThenDeploy, cfDeploy, publishSample } from "../lib/deploy.mjs";
import { COUNTER_DIR, REPO_ROOT, RESULTS_DIR, RUNS_DIR, hostnameFor, loadRepoEnv } from "../lib/env.mjs";
import { httpsRequest } from "../lib/http.mjs";
import { describeIdentity, failureIdentity, queryInvocationEvents, resolveHost, summarize, workersLogErrors } from "../lib/measure.mjs";
import { RunManifest, namesFor, newRunId } from "../lib/run.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";
import { prepareSpikeDir } from "../lib/spike-adapter.mjs";
import { sanitize } from "../lib/sanitize.mjs";

const PERFDO_DIR = join(REPO_ROOT, "samples/PerfDo");

/**
 * What a variant exposes: the request for a kind, and how to read the object id and the "fresh" facts from the answer.
 * @type {Record<string, { kinds: Record<string, (name: string, rid: string) => string>, defaultPlan: string, parse: (r: { headers: Record<string, any>, body: string }) => { doId: string, workerFresh: boolean } }>}
 */
const VARIANTS = {
  spike: {
    kinds: {
      do: (name, rid) => `/do?rid=${rid}&name=${name}&mode=rpc`,
      chain: (name, rid) => `/chain?rid=${rid}&name=${name}&mode=rpc`,
    },
    defaultPlan: "version:chain,version:do,name:do",
    parse: ({ body }) => {
      const j = JSON.parse(body);
      return { doId: String(j.do?.doId ?? ""), workerFresh: j.firstRequestInIsolate === true };
    },
  },
  perfdo: {
    kinds: Object.fromEntries(["min", "minarg", "minjw", "minjr", "mindoc", "minsqlq", "minsqli", "minasync", "mininit", "minsql"].map((k) => [k, (/** @type {string} */ name, /** @type {string} */ rid) => `/do/${k}/${name}?rid=${rid}`])),
    defaultPlan: "version:min,name:min,name:minasync,name:mininit,name:minsql",
    parse: ({ headers }) => ({ doId: String(headers["x-do-id"] ?? ""), workerFresh: String(headers["x-isolate-request"] ?? "") === "1" }),
  },
  counter: {
    kinds: { first: (name, rid) => `/do-first/${name}?rid=${rid}`, firstnosql: (name, rid) => `/do-first-nosql/${name}?rid=${rid}` },
    defaultPlan: "version:first,name:first",
    parse: ({ headers }) => ({ doId: String(headers["x-do-id"] ?? ""), workerFresh: String(headers["x-isolate-request"] ?? "") === "1" }),
  },
};

/**
 * `<mode>:<kind>[:<runs>[:<flags>]]`; `flags` (`nolinger+nobeat`, test-hooks builds only) are put in the object's name (`exp-<flags>-…`), where the host reads them.
 * @param {string} text @returns {{ mode: "version" | "name", kind: string, runs: number, flags: string }[]}
 */
export function parsePlan(text) {
  return text.split(",").map((item) => {
    const [mode, kind, runs, flags] = item.split(":");
    if (mode !== "version" && mode !== "name") throw new Error(`plan item "${item}": the mode is version or name`);
    return { mode, kind, runs: Number(runs || 10), flags: flags ?? "" };
  });
}

/**
 * @param {{ variant: string, plan?: string, publishArgs?: string[], label?: string, log?: (l: string) => void }} o
 */
export async function perfLeg({ variant, plan, publishArgs = [], label = variant, log = console.log }) {
  loadRepoEnv();
  const def = VARIANTS[variant];
  if (!def) throw new Error(`unknown variant ${variant}: ${Object.keys(VARIANTS).join(", ")}`);
  const items = parsePlan(plan ?? def.defaultPlan);
  for (const it of items) if (!def.kinds[it.kind]) throw new Error(`variant ${variant} has no kind ${it.kind}: ${Object.keys(def.kinds).join(", ")}`);
  const runId = newRunId();
  const scenario = variant === "spike" ? "spike" : variant === "perfdo" ? "perfdo" : "counter";
  const run = RunManifest.create(runId, RUNS_DIR, namesFor(runId, hostnameFor, scenario));
  const { worker, host } = run.names;
  log(`== perf leg ${label} (${variant}), run ${runId}: worker ${worker} on ${host}; plan ${items.map((i) => `${i.mode}:${i.kind}:${i.runs}${i.flags ? ":" + i.flags : ""}`).join(", ")}`);
  /** @type {Record<string, any>} */
  const result = { runId, variant, label, worker, host, plan: items, publishArgs, startedAt: new Date().toISOString(), items: [] };
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  /** @type {unknown} */
  let failure = null;
  const stamp = Date.now().toString(36);
  try {
    let dir;
    if (variant === "spike") dir = prepareSpikeDir(run.dir);
    else {
      dir = variant === "perfdo" ? PERFDO_DIR : COUNTER_DIR;
      result.publish = await publishSample(log, dir, publishArgs);
    }
    const token = await requireServiceToken();
    const allowTestHooks = publishArgs.some((a) => /CloudflareTestHooks=true/i.test(a));
    const first = await accessThenDeploy(run, token.id, `perf ${label} ${runId}`, log, { dir, allowTestHooks });
    result.deploy = { versionId: first.versionId, startupTimeMs: first.startupTimeMs, uploadRawKiB: first.uploadRawKiB, uploadGzipKiB: first.uploadGzipKiB };
    const ip = async () => resolveHost(host);
    /** @param {string} path */
    const call = async (path) => httpsRequest({ host, ip: await ip(), path, token, timeoutMs: 90000 }).catch((e) => ({ status: 0, body: String(e), headers: /** @type {Record<string, any>} */ ({}), ms: NaN, ttfbMs: NaN }));
    // The deploy above is itself a fresh version; wait until the route answers (Access and the new version settle) with a throwaway name.
    /** @type {any} */
    let readyAnswer = null;
    for (let i = 0; i < 24; i++) {
      readyAnswer = await call(def.kinds[items[0].kind](`ready${stamp}${i}`, `ready-${stamp}-${i}`));
      if (readyAnswer.status === 200) break;
      if (i % 6 === 5) log(`  readiness: ${describeIdentity(failureIdentity(readyAnswer))}`);
      await sleep(5000);
    }
    // A bundle that never answers 200 fails the leg now, with the identity of the answer and the Worker's error events, instead of burning every run on it.
    if (readyAnswer?.status !== 200) {
      result.readinessFailure = { identity: failureIdentity(readyAnswer), workersLogs: await workersLogErrors(worker, Date.now() - 20 * 60 * 1000).catch((e) => String(e)) };
      log(`!!! readiness failed: ${JSON.stringify(result.readinessFailure).slice(0, 1200)}`);
      throw new Error(`the deployed route never answered 200 (${describeIdentity(failureIdentity(readyAnswer))})`);
    }
    const startedAt = Date.now();
    /** @type {any[]} */
    const records = [];
    /** One measured run of a plan item. @param {number} index @param {{ mode: "version" | "name", kind: string, runs: number, flags: string }} item @param {number} i */
    const oneRun = async (index, item, i) => {
      const rid = `${item.mode}-${item.kind}-${stamp}-${index}-${i}`;
      const name = `${item.flags ? `exp-${item.flags}-` : ""}${item.kind}${stamp}x${index}x${i}`;
      /** @type {{ versionId: string | null, startupTimeMs: number | null } | undefined} */
      let deployed;
      if (item.mode === "version") {
        // A `cf deploy` that hangs to the 10 minute cap is retried once: it is the CLI or the platform, not the measurement.
        const d = await cfDeploy(run, `perf ${label} ${item.kind} ${i}`, { dir, allowTestHooks }).catch((e) => {
          if (!/timed out/.test(String(e))) throw e;
          log(`${item.kind} run ${i}: cf deploy timed out; retrying once`);
          return cfDeploy(run, `perf ${label} ${item.kind} ${i} (retry)`, { dir, allowTestHooks });
        });
        deployed = { versionId: d.versionId, startupTimeMs: d.startupTimeMs };
        await sleep(1500);
      }
      const r = await call(def.kinds[item.kind](name, rid));
      let parsed = { doId: "", workerFresh: false };
      try {
        parsed = def.parse({ headers: r.headers, body: r.body });
      } catch {
        /* a non-200 answer has no parsable body */
      }
      const countsAsValid = r.status === 200 && parsed.doId !== "" && (item.mode === "name" || parsed.workerFresh);
      const identity = r.status === 200 ? null : failureIdentity(r);
      const rec = { item: index, mode: item.mode, kind: item.kind, run: i, rid, status: r.status, ...(identity ? { identity } : {}), doId: parsed.doId, workerFresh: parsed.workerFresh, versionId: deployed?.versionId ?? null, externalMs: Math.round(r.ms) };
      records.push(rec);
      log(`${item.mode}:${item.kind}${item.flags ? ":" + item.flags : ""} run ${i}: HTTP ${r.status}, Worker fresh ${parsed.workerFresh}, external ${rec.externalMs} ms${countsAsValid ? "" : ` (excluded; ${describeIdentity(failureIdentity(r))})`}`);
      return countsAsValid;
    };
    // Version-mode items are interleaved round-robin (each run is a deploy): platform CPU drifts over minutes, so the variants of one comparison must share
    // the same hours. Name-mode items are interleaved the same way below.
    const versionItems = items.map((item, index) => ({ item, index, valid: 0, tries: 0 })).filter((x) => x.item.mode === "version");
    while (versionItems.some((x) => x.valid < x.item.runs && x.tries < x.item.runs + 6)) {
      for (const x of versionItems) {
        if (x.valid >= x.item.runs || x.tries >= x.item.runs + 6) continue;
        x.tries++;
        if (await oneRun(x.index, x.item, x.tries)) x.valid++;
      }
    }
    const nameItems = items.map((item, index) => ({ item, index })).filter((x) => x.item.mode === "name");
    for (const { item, index } of nameItems) for (let w = 0; w < 3; w++) await call(def.kinds[item.kind](`warm${stamp}${index}${w}`, `warm-${stamp}-${index}-${w}`));
    const rounds = Math.max(0, ...nameItems.map((x) => x.item.runs));
    for (let i = 1; i <= rounds; i++) for (const { item, index } of nameItems) if (i <= item.runs) await oneRun(index, item, i);

    // Platform numbers: poll Workers Logs until every record has its Worker event and an object event with a CPU time.
    /** @type {Awaited<ReturnType<typeof queryInvocationEvents>>} */
    let events = [];
    const wanted = records.filter((r) => r.status === 200);
    const doEventsOf = (/** @type {string} */ id) => events.filter((e) => e.executionModel === "durableObject" && e.durableObjectId === id && Number.isFinite(e.cpuTimeMs)).sort((a, b) => a.timestamp - b.timestamp);
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      await sleep(20000);
      events = await queryInvocationEvents(worker, startedAt - 60000, Date.now() + 60000);
      const have = wanted.filter((r) => events.some((e) => e.rid === r.rid && e.executionModel !== "durableObject") && doEventsOf(r.doId).length > 0).length;
      log(`workers logs: ${have}/${wanted.length} records complete`);
      if (have === wanted.length) break;
    }
    for (const r of records) {
      const w = events.find((x) => x.rid === r.rid && x.executionModel !== "durableObject");
      const d = doEventsOf(r.doId);
      r.worker = w ? { cpuMs: w.cpuTimeMs, wallMs: w.wallTimeMs, colo: w.colo, scriptVersion: w.scriptVersion } : null;
      r.versionMatches = w && r.versionId ? w.scriptVersion === r.versionId : null;
      r.doFirst = d[0] ? { cpuMs: d[0].cpuTimeMs, wallMs: d[0].wallTimeMs, scriptVersion: d[0].scriptVersion } : null;
      r.doLater = d.slice(1).map((e) => ({ cpuMs: e.cpuTimeMs, wallMs: e.wallTimeMs }));
    }
    for (const [index, item] of items.entries()) {
      const used = records.filter((r) => r.item === index && r.status === 200 && r.doId && (item.mode === "name" || r.workerFresh) && r.worker && r.doFirst && r.versionMatches !== false);
      const s = {
        mode: item.mode,
        kind: item.kind,
        flags: item.flags,
        n: used.length,
        doCpu: summarize(used.map((r) => r.doFirst.cpuMs)),
        doWall: summarize(used.map((r) => r.doFirst.wallMs)),
        workerCpu: summarize(used.map((r) => r.worker.cpuMs)),
        workerWall: summarize(used.map((r) => r.worker.wallMs)),
        chainCpu: summarize(used.map((r) => r.worker.cpuMs + r.doFirst.cpuMs)),
        colos: [...new Set(used.map((r) => r.worker.colo).filter(Boolean))],
        runs: records.filter((r) => r.item === index).map((r) => ({ run: r.run, status: r.status, workerFresh: r.workerFresh, workerCpuMs: r.worker?.cpuMs ?? null, workerWallMs: r.worker?.wallMs ?? null, doCpuMs: r.doFirst?.cpuMs ?? null, doWallMs: r.doFirst?.wallMs ?? null, doLater: r.doLater, versionMatches: r.versionMatches })),
      };
      result.items.push(s);
      log(`RESULT ${label} ${item.mode}:${item.kind}${item.flags ? ":" + item.flags : ""}: n=${s.n}; DO first-RPC CPU p50 ${s.doCpu.p50} / mean ${s.doCpu.mean} / p95 ${s.doCpu.p95} / max ${s.doCpu.max}, wall p50 ${s.doWall.p50} / p95 ${s.doWall.p95}; Worker CPU p50 ${s.workerCpu.p50} / p95 ${s.workerCpu.p95}, wall p50 ${s.workerWall.p50} / p95 ${s.workerWall.p95}; Worker+DO CPU p50 ${s.chainCpu.p50} / p95 ${s.chainCpu.p95}`);
    }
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
    const file = join(RESULTS_DIR, `perf-${label}-${runId}.json`);
    writeFileSync(file, sanitize(JSON.stringify(result, null, 2)) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !failure && teardown.ok, result };
}
