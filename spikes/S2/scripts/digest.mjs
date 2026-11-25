// Digest of a raw cold-start result: per-run cold table and p50/p95 summaries. Pure function of the raw records, so
// `node scripts/digest.mjs results/<file>.json` regenerates `coldRuns` and `summary` from the stored `runs`.
import { readFileSync, writeFileSync } from "node:fs";
import { summarize } from "@cfnet/spikes-shared/lib/measure.mjs";

/**
 * @param {string} scenario hello | chain | do
 * @param {object[]} records raw runs (as written by cold.mjs)
 */
export function digest(scenario, records) {
  const cold = records.map((r) => {
    const a = r.requests[0];
    const w = a.platform?.worker;
    const d = r.platformDo?.[0];
    // The deploy-reported version must be the one that served the measured invocation(s): right after a deploy the previous
    // version can still serve for a moment. hello/chain: the Worker event; do: the DO event.
    const v = r.deploy?.versionId;
    const versionOk = !v || (scenario.startsWith("do") ? d?.scriptVersion === v : w?.scriptVersion === v); // chain: the Worker is the fresh version; the DO may still run the previous one (see doOnPreviousVersion)
    return {
      run: r.run,
      // A run counts only if the request was served 200 by the freshly deployed version, in a fresh isolate (hello/chain)
      // or on a first-ever DO call (do).
      valid: a.status === 200 && versionOk && (scenario.startsWith("do") ? a.json?.do?.firstCallOnInstance === true : a.json?.firstRequestInIsolate === true) &&
        // a DO activation that landed in an isolate another DO instance already warmed is not a cold start (observed once, hint=apac)
        (a.json?.do ? a.json.do.isolateRequest === 1 : true),
      doOnPreviousVersion: scenario === "chain" && d && v ? d.scriptVersion !== v : null,
      workerWarm: a.json ? !a.json.firstRequestInIsolate : null,
      colo: a.json?.colo,
      cfRay: a.cfRay,
      doIsolateFresh: a.json?.do ? a.json.do.isolateRequest === 1 : null,
      startupTimeMs: r.deploy?.startupTimeMs,
      workerCpuMs: w?.cpuTimeMs,
      workerWallMs: w?.wallTimeMs,
      doCpuMs: d?.cpuTimeMs,
      doWallMs: d?.wallTimeMs,
      sumCpuMs: scenario === "chain" && w && d ? w.cpuTimeMs + d.cpuTimeMs : undefined,
      extTtfbMs: a.external?.ttfbMs,
      extTtfbAfterTlsMs: a.external?.ttfbAfterTlsMs,
      extTotalMs: a.external?.totalMs,
    };
  });
  const ok = cold.filter((c) => c.valid);
  const col = (k) => ok.map((c) => c[k]);
  const all = records.flatMap((r) => r.requests);
  // Requests 2..N that landed on the same (warm) Worker isolate vs on a brand-new isolate of the same version.
  const warmRows = all.filter((x) => x.k >= 2 && x.json?.isolateRequest > 1);
  const extraCold = all.filter((x) => x.k >= 2 && x.json?.isolateRequest === 1 && x.json?.firstRequestInIsolate);
  const warmAt = (n) => warmRows.filter((x) => x.k === n);
  return {
    coldRuns: cold,
    summary: {
      validRuns: ok.length,
      excludedRuns: cold.filter((c) => !c.valid).map((c) => ({ run: c.run, doIsolateFresh: c.doIsolateFresh, workerWarm: c.workerWarm })),
      startupTimeMs: summarize(col("startupTimeMs")),
      platformWorkerCpuMs: summarize(col("workerCpuMs")),
      platformWorkerWallMs: summarize(col("workerWallMs")),
      platformDoCpuMs: summarize(col("doCpuMs")),
      platformDoWallMs: summarize(col("doWallMs")),
      platformSumCpuMs: summarize(col("sumCpuMs")),
      externalTtfbMs: summarize(col("extTtfbMs")),
      externalTtfbAfterTlsMs: summarize(col("extTtfbAfterTlsMs")),
      externalTotalMs: summarize(col("extTotalMs")),
      warmRequests: warmRows.length,
      warmWorkerCpuMs: summarize(warmRows.map((x) => x.platform?.worker?.cpuTimeMs)),
      warmWorkerWallMs: summarize(warmRows.map((x) => x.platform?.worker?.wallTimeMs)),
      warmExternalTtfbAfterTlsMs: summarize(warmRows.map((x) => x.external?.ttfbAfterTlsMs)),
      warmRequest2: { n: warmAt(2).length, workerCpuMs: summarize(warmAt(2).map((x) => x.platform?.worker?.cpuTimeMs)), extTtfbAfterTlsMs: summarize(warmAt(2).map((x) => x.external?.ttfbAfterTlsMs)) },
      warmRequest10: { n: warmAt(10).length, workerCpuMs: summarize(warmAt(10).map((x) => x.platform?.worker?.cpuTimeMs)), extTtfbAfterTlsMs: summarize(warmAt(10).map((x) => x.external?.ttfbAfterTlsMs)) },
      // Requests 2..N that the platform sent to a NEW isolate (fan-out): extra cold samples of the same version.
      fanOutColdRequests: extraCold.length,
      fanOutColdWorkerCpuMs: summarize(extraCold.map((x) => x.platform?.worker?.cpuTimeMs)),
      fanOutColdWorkerWallMs: summarize(extraCold.map((x) => x.platform?.worker?.wallTimeMs)),
      // Warm DO invocations (2nd call on the same DO onward): the DO's own invocation events after the activation.
      warmDoCpuMs: summarize(records.flatMap((r) => (r.platformDo ?? []).slice(1).map((e) => e.cpuTimeMs))),
      warmDoWallMs: summarize(records.flatMap((r) => (r.platformDo ?? []).slice(1).map((e) => e.wallTimeMs))),
      locations: [...new Set(all.filter((x) => x.k === 3).map((x) => JSON.stringify({ worker: x.json?.location ?? null, do: x.json?.do?.location ?? null })))].map((j) => JSON.parse(j)),
      memory: all.filter((x) => x.k === 2).map((x) => x.json?.memory ?? x.json?.do?.memory).filter(Boolean),
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  const doc = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(doc, digest(doc.scenario, doc.runs));
  writeFileSync(file, JSON.stringify(doc, null, 1) + "\n");
  console.log(`re-digested ${file}`);
}
