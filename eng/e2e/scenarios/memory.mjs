// Deployed memory (US-RT-06, IMP-80): the NORMAL builds (never test hooks) of hello, Todo, the Counter Durable Object and the Onboarding workflow with a ~1 MiB step output are deployed under
// the harness names, driven with load, and the isolate memory the platform recorded for the Worker is read from the GraphQL Analytics API (`workersInvocationsAdaptive`
// quantiles.memoryUsageBytesP50/P90/P99/P999, by script, eventType and status, in the load's time window; polled with a bounded wait for the analytics lag, before teardown). P999 is compared with the
// 64 MB gate of IMP-78 read as 64 MiB (67,108,864 bytes: the same reading as the local PT-MEM gate). A figure above the gate is a FINDING: it is reported and the gate is not raised.
// Resources per cell: the run's Worker, Access app and policy (created before the deploy), plus D1 (Todo) and the workflow (Onboarding); teardown in `finally`, verified by name.
import { Agent } from "node:https";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUDGETS } from "../../lib/budgets.mjs";
import { accessThenDeploy, predeployStamp, publishSample, scanWranglerBundle, versionStartupTime } from "../lib/deploy.mjs";
import { COUNTER_DIR, ONBOARDING_DIR, RESULTS_DIR, RUNS_DIR, SAMPLE_DIR, hostnameFor, loadRepoEnv } from "../lib/env.mjs";
import { httpsRequest, waitFor } from "../lib/http.mjs";
import { pollMemory, queryMemoryWindow } from "../lib/memory-graphql.mjs";
import { resolveHost } from "../lib/measure.mjs";
import { RunManifest, namesFor, newRunId } from "../lib/run.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";
import { todoLeg } from "./todo.mjs";

const MIB = 1024 * 1024;
export const MEMORY_GATE_BYTES = BUDGETS.memoryMB * MIB;
const mib = (/** @type {number} */ b) => Math.round((b / MIB) * 10) / 10;

/** `count` calls with at most `width` in flight; returns how many did not return true. @param {number} count @param {number} width @param {(i: number) => Promise<boolean>} fn */
async function pool(count, width, fn) {
  let next = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (;;) {
        const i = next++;
        if (i >= count) return;
        if (!(await fn(i).catch(() => false))) failed++;
      }
    }),
  );
  return failed;
}

/**
 * Turns the analytics groups of a cell into the figures of the report and the gate verdict.
 * @param {string} cell @param {Awaited<ReturnType<typeof pollMemory>>} analytics @param {number} driven
 */
export function summarizeMemory(cell, analytics, driven) {
  const groups = analytics.groups.filter((g) => Number.isFinite(g.memoryP999));
  const total = analytics.groups.reduce((a, g) => a + g.requests, 0);
  const worst = (/** @type {keyof (typeof groups)[number]} */ k) => (groups.length ? Math.max(...groups.map((g) => /** @type {number} */ (g[k]))) : NaN);
  // The headline P50 is the request-weighted median of the groups' P50 (the groups differ only by eventType and status).
  const p50 = groups.length ? groups.reduce((a, g) => a + g.memoryP50 * g.requests, 0) / Math.max(1, groups.reduce((a, g) => a + g.requests, 0)) : NaN;
  const exceeded = analytics.groups.filter((g) => /exceededMemory/i.test(g.status)).reduce((a, g) => a + g.requests, 0);
  const p999 = worst("memoryP999");
  return {
    cell,
    driven,
    analyticsInvocations: total,
    caughtUp: analytics.caughtUp,
    memoryMiB: { p50: mib(p50), p99: mib(worst("memoryP99")), p999: mib(p999) },
    gateMiB: BUDGETS.memoryMB,
    overGate: Number.isFinite(p999) && p999 > MEMORY_GATE_BYTES,
    exceededMemoryInvocations: exceeded,
    statuses: Object.fromEntries(Object.entries(Object.groupBy(analytics.groups, (g) => g.status)).map(([k, v]) => [k, (v ?? []).reduce((a, g) => a + g.requests, 0)])),
    groups: analytics.groups.map((g) => ({ eventType: g.eventType, status: g.status, requests: g.requests, p50MiB: mib(g.memoryP50), p99MiB: mib(g.memoryP99), p999MiB: mib(g.memoryP999) })),
  };
}

/** Polls the analytics for a script and window, logs and returns the cell summary. @param {{ cell: string, script: string, from: string, driven: number, log: (l: string) => void }} o */
async function measure({ cell, script, from, driven, log }) {
  const to = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  // Read while the Worker exists: bounded to 5 minutes here (the analytics lag was over 10 minutes on 2026-11-27); the late read after teardown waits for the rest.
  const analytics = await pollMemory({ script, from, to, expectedRequests: driven, timeoutMs: 5 * 60 * 1000, log });
  const s = { ...summarizeMemory(cell, analytics, driven), window: { from, to }, script, attribution: "scriptName (read while the Worker exists)", waitedSeconds: analytics.waitedSeconds };
  log(`MEMORY ${cell}: ${s.analyticsInvocations} invocation(s) in analytics (driven ${driven}), isolate memory P50 ${s.memoryMiB.p50} / P99 ${s.memoryMiB.p99} / P999 ${s.memoryMiB.p999} MiB against ${s.gateMiB} MiB${s.overGate ? "  ** FINDING: over the gate **" : ""}; exceededMemory ${s.exceededMemoryInvocations}; statuses ${JSON.stringify(s.statuses)}`);
  return s;
}

/**
 * The late read, after teardown: the analytics lag can exceed the bounded wait while the Worker exists, and a deleted script's rows are reported under `__unknown__`, so the cell's window is
 * read once more without the script filter (the harness runs one cell at a time on an otherwise empty account; every script name seen in the window is recorded).
 * @param {{ cell: string, script: string, window: { from: string, to: string }, driven: number, log: (l: string) => void, wait?: boolean }} o `wait`: poll (up to 14 minutes) for the analytics lag instead of reading once
 */
async function lateRead({ cell, script, window, driven, log, wait = true }) {
  const to = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  let scripts = /** @type {string[]} */ ([]);
  const polled = await pollMemory({
    script,
    from: window.from,
    to,
    expectedRequests: driven,
    timeoutMs: wait ? 14 * 60 * 1000 : 0,
    log,
    fetchOnce: async () => {
      const w = await queryMemoryWindow({ from: window.from, to, script });
      scripts = w.allScripts;
      return { groups: w.groups, requests: w.requests };
    },
  });
  const w = { groups: polled.groups, requests: polled.requests, allScripts: scripts };
  const s = { ...summarizeMemory(cell, { groups: w.groups, requests: w.requests, polls: polled.polls, caughtUp: polled.caughtUp, waitedSeconds: polled.waitedSeconds }, driven), waitedSeconds: polled.waitedSeconds, window: { from: window.from, to }, script, scriptsSeenInWindow: w.allScripts, attribution: "window read after teardown (scriptName __unknown__ for the deleted script)" };
  log(`MEMORY (late read) ${cell}: ${s.analyticsInvocations} invocation(s) in the window (driven ${driven}; scripts seen: ${w.allScripts.join(", ") || "none"}), isolate memory P50 ${s.memoryMiB.p50} / P99 ${s.memoryMiB.p99} / P999 ${s.memoryMiB.p999} MiB against ${s.gateMiB} MiB${s.overGate ? "  ** FINDING: over the gate **" : ""}; exceededMemory ${s.exceededMemoryInvocations}; statuses ${JSON.stringify(s.statuses)}`);
  return s;
}

/**
 * One deployed cell of a plain sample (hello, Counter, Onboarding): publish, scan, Access first, deploy, readiness, load, analytics, teardown.
 * @param {{ cell: string, dir: string, scenario: "hello" | "counter" | "wf", ready: string, load: (c: { call: (path: string, method?: string, body?: unknown) => Promise<any>, fire: (path: string, method?: string, body?: unknown) => Promise<any>, log: (l: string) => void }) => Promise<{ driven: number, failed: number, note?: string }>, log: (l: string) => void }} o
 */
async function plainCell({ cell, dir, scenario, ready, load, log }) {
  loadRepoEnv();
  const runId = newRunId();
  const run = RunManifest.create(runId, RUNS_DIR, namesFor(runId, hostnameFor, scenario));
  const names = /** @type {any} */ (run.names);
  log(`== memory cell ${cell}, run ${runId}: worker ${names.worker} on ${names.host}`);
  /** @type {Record<string, any>} */
  const result = { cell, runId, worker: names.worker, host: names.host, startedAt: new Date().toISOString(), steps: {} };
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  try {
    result.steps.publish = await publishSample(log, dir);
    result.steps.bundleScan = await scanWranglerBundle("11.0.0", log, dir);
    if (result.steps.bundleScan.unreviewed !== 0) throw new Error("the Wrangler bundle has unreviewed cfw-scan findings");
    result.steps.predeploy = await predeployStamp(log, dir);
    const token = await requireServiceToken();
    if (scenario === "wf") run.record("workflow", names.workflow, "planned");
    const deploy = await accessThenDeploy(run, token.id, `e2e ${runId} memory ${cell}`, log, { dir });
    if (scenario === "wf") run.record("workflow", names.workflow, "created");
    const reported = await versionStartupTime(names.worker, dir);
    result.steps.deploy = { versionId: deploy.versionId, startupTimeMs: deploy.startupTimeMs, versionReportedStartupTimeMs: reported.startupTimeMs, uploadRawKiB: deploy.uploadRawKiB };
    const ip = async () => resolveHost(names.host);
    const call = async (/** @type {string} */ path, method = "GET", /** @type {unknown} */ body = undefined) =>
      httpsRequest({ host: names.host, ip: await ip(), path, method, body: body === undefined ? undefined : JSON.stringify(body), token, timeoutMs: 90000 });
    await waitFor(async () => httpsRequest({ host: names.host, ip: await ip(), path: ready, timeoutMs: 30000 }), (r) => r.status === 302 || r.status === 403, { tries: 40, delayMs: 5000 });
    await waitFor(() => call(ready), (r) => r.status === 200, { tries: 24, delayMs: 5000 });
    const agent = new Agent({ keepAlive: true, maxSockets: 100 });
    const fixedIp = await ip();
    const fire = (/** @type {string} */ path, method = "GET", /** @type {unknown} */ body = undefined) =>
      httpsRequest({ host: names.host, ip: fixedIp, path, method, body: body === undefined ? undefined : JSON.stringify(body), token, agent, timeoutMs: 90000 });
    const from = new Date(Date.now() - 60 * 1000).toISOString();
    const started = Date.now();
    const l = await load({ call, fire, log });
    agent.destroy();
    result.steps.load = { ...l, seconds: Math.round((Date.now() - started) / 100) / 10 };
    result.window = { from };
    log(`load ${cell}: ${l.driven} request(s), ${l.failed} failed, ${result.steps.load.seconds} s${l.note ? `; ${l.note}` : ""}`);
    result.steps.memory = await measure({ cell, script: names.worker, from, driven: l.driven, log });
  } catch (e) {
    result.failure = sanitize(String(/** @type {any} */ (e)?.stack ?? e).split("\n").slice(0, 8).join("\n"));
    log(`!!! cell ${cell} failed: ${String(e)}`);
  } finally {
    try {
      teardown = await teardownRun(run, { log });
    } catch (e) {
      log(`!!! teardown threw: ${String(e)}`);
      teardown = { ok: false, lines: [String(e)] };
    }
    result.teardown = { ok: teardown.ok, verify: teardown.lines };
    result.finishedAt = new Date().toISOString();
    if (result.steps.memory && !result.steps.memory.caughtUp && result.window) {
      try {
        result.steps.memoryLate = await lateRead({ cell, script: names.worker, window: result.window, driven: result.steps.memory.driven, log });
      } catch (e) {
        log(`late read failed: ${String(e)}`);
      }
    }
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `memory-${cell}-${runId}.json`);
    writeFileSync(file, sanitize(JSON.stringify(result, null, 2)) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !result.failure && teardown.ok, result };
}

/** @param {(l: string) => void} log */
const helloCell = (log) =>
  plainCell({
    cell: "hello",
    dir: SAMPLE_DIR,
    scenario: "hello",
    ready: "/hello/Ada",
    log,
    // Phase 1: 100 concurrent connections, 5,000 requests of the synchronous handler (the deployed counterpart of the local PT-MEM profile, half the volume). Phase 2: 25,000 requests of the
    // asynchronous `/delay/1` handler at the same concurrency, bounded to 8 minutes: under `cf dev` an isolate that served more than about 12,000 async-handler requests started to answer 500
    // "Cannot perform I/O on behalf of a different request" (IMP-80); the deployed run shows whether the platform does the same, and keeps the identity of the first failing answer.
    load: async ({ fire, log }) => {
      let failed = await pool(5000, 100, async (i) => (await fire(`/hello/N${i % 50}`)).status === 200);
      const deadline = Date.now() + 8 * 60 * 1000;
      /** @type {Record<string, unknown> | null} */
      let first = null;
      let done = 0;
      const asyncFailed = await pool(25000, 100, async () => {
        if (Date.now() > deadline) return true;
        done++;
        const r = await fire("/delay/1");
        if (r.status !== 200 && !first) first = { atRequest: done, status: r.status, reason: r.headers["x-cfw-reason"] ?? null, cfRay: r.headers["cf-ray"] ?? null, body: String(r.body).slice(0, 200) };
        return r.status === 200;
      });
      failed += asyncFailed;
      log(`hello async phase: ${done} request(s) of /delay/1, ${asyncFailed} failed${first ? `; first failure ${JSON.stringify(first)}` : ""}`);
      return { driven: 5000 + done, failed, note: `${done} async /delay/1 requests, ${asyncFailed} failed${first ? `, first failure ${JSON.stringify(first)}` : ""}` };
    },
  });

/** @param {(l: string) => void} log */
const counterCell = (log) =>
  plainCell({
    cell: "counter",
    dir: COUNTER_DIR,
    scenario: "counter",
    ready: "/counter/ready",
    log,
    // 50 objects, 2,000 increments (SQL and KV in the object): Worker and Durable Object invocations; the DO events show up under their own eventType in the same dataset.
    load: async ({ fire }) => ({
      driven: 2000,
      failed: await pool(2000, 50, async (i) => (await fire(`/counter/mem${i % 50}/increment`, "POST")).status === 200),
      note: "50 objects; analytics counts Worker and Durable Object invocations separately, so its invocation total is above the request count",
    }),
  });

/** The Onboarding workflow with a ~1 MiB step output (padKb 1000: the platform caps a step result at 1 MiB); 20 runs, 5 at a time. @param {(l: string) => void} log */
const onboardingCell = (log) =>
  plainCell({
    cell: "onboarding-1mib-step",
    dir: ONBOARDING_DIR,
    scenario: "wf",
    ready: "/plain/5",
    log,
    load: async ({ fire }) => {
      const failed = await pool(20, 5, async (i) => {
        const id = `mem-${Date.now().toString(36)}-${i}`;
        if ((await fire(`/onboard?id=${id}`, "POST", { name: "Ada", sleepMs: 50, padKb: 1000 })).status !== 201) return false;
        await new Promise((r) => setTimeout(r, 1500));
        if ((await fire(`/onboard/${id}/approve?approved=true&by=ada`, "POST")).status !== 202) return false;
        const deadline = Date.now() + 120000;
        while (Date.now() < deadline) {
          const status = JSON.parse((await fire(`/onboard/${id}`)).body);
          if (status.state === "Complete") return true;
          if (status.state === "Errored") return false;
          await new Promise((r) => setTimeout(r, 1000));
        }
        return false;
      });
      return { driven: 20 * 8, failed, note: "20 workflow runs; the Worker handles a start, an approval and several status reads per run, and the run itself is a Workflow invocation of the same script" };
    },
  });

/** Todo: the harness leg (D1 created and migrated, Access first) with a CRUD load after its smoke checks. @param {(l: string) => void} log */
async function todoCell(log) {
  /** @type {any} */
  let memory = null;
  const leg = await todoLeg({
    log,
    afterChecks: async ({ names, call }) => {
      const from = new Date(Date.now() - 60 * 1000).toISOString();
      const started = Date.now();
      // 300 iterations of create, read, update, delete (1,200 requests), 20 at a time.
      const failed = await pool(300, 20, async (i) => {
        const made = await call("/todos", "POST", { title: `memory ${i}`, notes: "x".repeat(200) });
        if (made.status !== 201) return false;
        const id = JSON.parse(made.body).id;
        const got = await call(`/todos/${id}`);
        const put = await call(`/todos/${id}`, "PUT", { title: `memory ${i} changed` });
        const del = await call(`/todos/${id}`, "DELETE");
        return got.status === 200 && put.status === 200 && del.status === 204;
      });
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      log(`load todo: 1200 request(s), ${failed} iteration(s) failed, ${seconds} s`);
      memory = await measure({ cell: "todo", script: names.worker, from, driven: 1200 + 20, log });
      return { driven: 1200, failed, seconds, memory };
    },
  });
  /** @type {any} */
  let late = null;
  if (memory && !memory.caughtUp) late = await lateRead({ cell: "todo", script: leg.result.worker, window: memory.window, driven: memory.driven, log }).catch((e) => (log(`late read failed: ${String(e)}`), null));
  const out = { cell: "todo", runId: leg.result.runId, steps: { memory, memoryLate: late }, teardown: leg.result.teardown, failure: leg.result.failure };
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(join(RESULTS_DIR, `memory-todo-${leg.result.runId}.json`), sanitize(JSON.stringify(out, null, 2)) + "\n");
  return { ok: leg.ok && memory !== null, result: out };
}

/**
 * The deployed memory scenario. @param {{ cells?: string[], log?: (l: string) => void }} [o]
 */
export async function memoryLeg({ cells = ["hello", "todo", "counter", "onboarding"], log = console.log } = {}) {
  /** @type {Record<string, any>[]} */
  const out = [];
  let ok = true;
  for (const cell of cells) {
    const r = cell === "hello" ? await helloCell(log) : cell === "counter" ? await counterCell(log) : cell === "todo" ? await todoCell(log) : cell === "onboarding" ? await onboardingCell(log) : null;
    if (!r) throw new Error(`unknown memory cell ${cell}`);
    ok &&= r.ok;
    out.push({ cell, runId: r.result.runId, memory: r.result.steps?.memoryLate && r.result.steps.memoryLate.analyticsInvocations > 0 && !(r.result.steps.memory?.analyticsInvocations > 0) ? r.result.steps.memoryLate : (r.result.steps?.memory ?? null), teardownOk: r.result.teardown?.ok ?? null, failure: r.result.failure ?? null });
  }
  const over = out.filter((o) => o.memory?.overGate);
  log(`memory summary (gate ${BUDGETS.memoryMB} MiB, isolate memory P999): ${out.map((o) => `${o.cell} ${o.memory ? o.memory.memoryMiB.p50 + " / " + o.memory.memoryMiB.p99 + " / " + o.memory.memoryMiB.p999 : "no data"}`).join("; ")}`);
  if (over.length) log(`FINDING: over the memory gate: ${over.map((o) => o.cell).join(", ")}`);
  return { ok, cells: out };
}

/**
 * Reads the analytics again for a finished cell (its result file names the run, the Worker and the start; the window is the run's own): used when the first read came back before the
 * analytics lag was over. Writes a new file `memory-late-<cell>-<runid>.json`; the original result file is never changed.
 * @param {string} file path of a `memory-<cell>-<runid>.json` result
 * @param {(l: string) => void} [log]
 */
export async function readLate(file, log = console.log) {
  loadRepoEnv();
  const { readFileSync } = await import("node:fs");
  const r = JSON.parse(readFileSync(file, "utf8"));
  const from = r.window?.from ?? new Date(new Date(r.startedAt).getTime() - 60 * 1000).toISOString();
  const driven = r.steps?.load?.driven ?? r.steps?.memory?.driven ?? 0;
  const late = await lateRead({ cell: r.cell, script: r.worker, window: { from }, driven, log, wait: false });
  const out = { cell: r.cell, runId: r.runId, source: file.split("/").pop(), readAt: new Date().toISOString(), memoryLate: late };
  const target = join(RESULTS_DIR, `memory-late-${r.cell}-${r.runId}.json`);
  writeFileSync(target, JSON.stringify(out, null, 2) + "\n");
  log(`results written to ${target}`);
  return out;
}
