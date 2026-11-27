// PT-COLD (hello), spec §14.12 / DEC-37: cold first requests, a fresh Worker version per run (a new version runs in a new isolate).
// Per run: `cf deploy --message` (new version), one first request through the Access service token, then a few warm requests. After all
// runs the platform numbers (CPU time, wall time per invocation) are read from Workers Logs (events appear 10-40 s late: poll), matched by
// the run's `rid` query parameter and checked against the deployed version (`scriptVersion`). Runs whose first request was not the first
// in a fresh isolate (x-isolate-request != 1) or was answered by the previous version are excluded and replaced.
import { BUDGETS, REFERENCE } from "../../lib/budgets.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { cfDeploy } from "../lib/deploy.mjs";
import { httpsRequest } from "../lib/http.mjs";
import { queryInvocationEvents, resolveHost, summarize } from "../lib/measure.mjs";

/** Hello cold budget (IMP-78): platform CPU <= 15 s. Wall time has no gate: it is measured and reported (the S2-derived 520 ms CPU / 600 ms wall are `reference` only). */
export const HELLO_COLD_BUDGET = { cpuMs: BUDGETS.coldCpuMs, wallMs: null, reference: { cpuMs: REFERENCE.coldCpuMs.hello, wallMs: REFERENCE.coldWallMs.hello } };

/**
 * @param {{ run: import("../lib/run.mjs").RunManifest, token: { clientId: string, clientSecret: string }, runs?: number, maxAttempts?: number, warmRequests?: number, pollMinutes?: number, log?: (l: string) => void }} o
 */
export async function ptColdHello({ run, token, runs = 10, maxAttempts = 16, warmRequests = 3, pollMinutes = 6, log = console.log }) {
  const { worker, host } = run.names;
  const startedAt = Date.now();
  const stamp = Date.now().toString(36);
  /** @type {any[]} */
  const records = [];
  let valid = 0;
  for (let i = 1; i <= maxAttempts && valid < runs; i++) {
    const rid = `cold-${stamp}-${i}`;
    const deploy = await cfDeploy(run, `pt-cold ${run.runId} run ${i}`);
    await sleep(1500); // let the new version take over the route before the measured request
    const ip = await resolveHost(host);
    const first = await httpsRequest({ host, ip, path: `/hello/Ada?rid=${rid}`, token, timeoutMs: 90000 }).catch((e) => ({ status: 0, body: String(e), headers: {}, ms: NaN, ttfbMs: NaN }));
    const isolate = String(first.headers["x-isolate"] ?? "");
    const firstInIsolate = String(first.headers["x-isolate-request"] ?? "") === "1";
    const rec = { run: i, rid, versionId: deploy.versionId, startupTimeMs: deploy.startupTimeMs, status: first.status, firstInIsolate, isolate, externalMs: Math.round(first.ms), externalTtfbMs: Math.round(first.ttfbMs), warm: /** @type {any[]} */ ([]) };
    for (let k = 2; k < 2 + warmRequests && first.status === 200; k++) {
      const w = await httpsRequest({ host, ip, path: `/hello/Ada?rid=${rid}-w${k}`, token, timeoutMs: 60000 }).catch(() => null);
      rec.warm.push({ rid: `${rid}-w${k}`, status: w?.status ?? 0, isolateRequest: Number(w?.headers["x-isolate-request"] ?? NaN), sameIsolate: w?.headers["x-isolate"] === isolate });
    }
    records.push(rec);
    const countsAsValid = rec.status === 200 && rec.firstInIsolate;
    if (countsAsValid) valid++;
    log(`cold run ${i}: HTTP ${rec.status}, first in fresh isolate ${rec.firstInIsolate}, external ${rec.externalMs} ms, startup ${rec.startupTimeMs} ms, version ${String(rec.versionId).slice(0, 8)}${countsAsValid ? "" : " (excluded)"}`);
  }

  // Platform numbers: poll Workers Logs until every run's first event is present (or give up).
  const wanted = records.filter((r) => r.status === 200);
  /** @type {Awaited<ReturnType<typeof queryInvocationEvents>>} */
  let events = [];
  const deadline = Date.now() + pollMinutes * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(20000);
    events = await queryInvocationEvents(worker, startedAt - 60000, Date.now() + 60000);
    const have = wanted.filter((r) => events.some((e) => e.rid === r.rid)).length;
    log(`workers logs: ${have}/${wanted.length} first-request events visible`);
    if (have === wanted.length) break;
  }
  for (const r of records) {
    const e = events.find((x) => x.eventType === "fetch" && x.executionModel !== "durableObject" && x.rid === r.rid);
    r.event = e ? { cpuMs: e.cpuTimeMs, wallMs: e.wallTimeMs, colo: e.colo, scriptVersion: e.scriptVersion, outcome: e.outcome } : null;
    r.versionMatches = e ? e.scriptVersion === r.versionId : null;
    r.warmEvents = r.warm.map((w) => events.find((x) => x.rid === w.rid)?.cpuTimeMs ?? null);
  }
  const used = records.filter((r) => r.status === 200 && r.firstInIsolate && r.event && r.versionMatches);
  const cpu = summarize(used.map((r) => r.event.cpuMs));
  const wall = summarize(used.map((r) => r.event.wallMs));
  const warmCpu = summarize(records.flatMap((r) => r.warmEvents.filter((x) => x !== null)));
  const excluded = records.filter((r) => !used.includes(r)).map((r) => ({ run: r.run, why: r.status !== 200 ? `HTTP ${r.status}` : !r.firstInIsolate ? "not the first request in a fresh isolate" : !r.event ? "no platform event found" : "answered by another version" }));
  const verdict = {
    cpuP95WithinBudget: cpu.p95 !== null && cpu.p95 <= HELLO_COLD_BUDGET.cpuMs,
    cpuMaxWithinBudget: cpu.max !== null && cpu.max <= HELLO_COLD_BUDGET.cpuMs,
  };
  log(`PT-COLD hello: n=${used.length} valid runs; CPU p50 ${cpu.p50} / p95 ${cpu.p95} / max ${cpu.max} ms (budget ${HELLO_COLD_BUDGET.cpuMs}); wall p50 ${wall.p50} / p95 ${wall.p95} / max ${wall.max} ms (no wall gate); warm CPU p50 ${warmCpu.p50} ms`);
  return {
    scenario: "PT-COLD hello (JIT)",
    budget: HELLO_COLD_BUDGET,
    n: used.length,
    cpu,
    wall,
    warmCpu,
    external: summarize(used.map((r) => r.externalMs)),
    startupTimeMs: summarize(records.map((r) => r.startupTimeMs)),
    colos: [...new Set(used.map((r) => r.event.colo).filter(Boolean))],
    vantage: "one client (this Mac), one network path; the spec asks for >= 2 regions, which cannot be produced from here",
    verdict,
    excluded,
    runs: records.map((r) => ({ run: r.run, status: r.status, firstInIsolate: r.firstInIsolate, externalMs: r.externalMs, startupTimeMs: r.startupTimeMs, cpuMs: r.event?.cpuMs ?? null, wallMs: r.event?.wallMs ?? null, colo: r.event?.colo ?? null, versionMatches: r.versionMatches })),
  };
}
