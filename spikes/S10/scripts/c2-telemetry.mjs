// Round-3 C2 telemetry: for the failed probes of c2.mjs runs, find the Workers Logs events of the same requests by their `rid` and report what the platform recorded.
// Stage 1: every NON-ok invocation event of the Worker in the run window (`$workers.outcome != ok`): outcome, CPU/wall, status, rid, requestId.
// Stage 2: for each of those requests the events with the same `$metadata.requestId` (the handler logs `{"s10":"req","rid","isolate","n","cold","state"}` when it starts),
//          which names the isolate that ran the request even when the client got a platform error page without headers.
// Needs the repo `.env` API token (Workers Observability read), loaded by the shared lib. Usage:
//   node scripts/c2-telemetry.mjs <worker-name> <window-minutes> out/c2-c.json[,out/c2-b.json] --out results/c2-telemetry-<control>.json
import { readFileSync, writeFileSync } from "node:fs";
import { accountId, cfApiRaw } from "@cfnet/spikes-shared/lib/cloudflare.mjs";

const [service, minutes, files] = process.argv.slice(2);
const args = process.argv.slice(5);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const runs = files.split(",").map((f) => JSON.parse(readFileSync(f, "utf8")));
const from = Date.now() - Number(minutes) * 60 * 1000;
const to = Date.now() + 60000;
async function query(filters, limit = 100) {
  const out = [];
  let offset;
  for (let page = 0; page < 10; page++) {
    const body = { queryId: `c2-${service}`, view: "events", limit, timeframe: { from, to }, parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: service }, ...filters], filterCombination: "and" }, ...(offset ? { offset } : {}) };
    let r;
    for (let attempt = 0; ; attempt++) {
      try { r = await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body }); break; } catch (e) { if (attempt >= 5) throw e; await new Promise((res) => setTimeout(res, 2000 * (attempt + 1))); } // the API answered 403 under a burst of queries: back off
    }
    await new Promise((res) => setTimeout(res, 250));
    const events = r.result?.events?.events ?? [];
    out.push(...events);
    if (events.length < limit) break;
    offset = events[events.length - 1].$metadata.id;
  }
  return out;
}
const nonOk = await query([{ key: "$workers.outcome", type: "string", operation: "neq", value: "ok" }]);
console.log(`${nonOk.length} non-ok invocation events for ${service} in the last ${minutes} min`);
const failed = new Map(); // rid -> probe
for (const run of runs) for (const row of run.rows ?? []) for (const p of row.failedProbes ?? []) failed.set(p.rid, { control: run.control, rep: row.rep, ...p });
const rows = [];
const prefix = arg("rid-prefix", "");
for (const e of nonOk) {
  const w = e.$workers ?? {};
  if (prefix && !(w.event?.search?.rid ?? "").startsWith(prefix)) continue;
  const rid = w.event?.search?.rid ?? null;
  const requestId = e.$metadata?.requestId ?? null;
  let logLine = null;
  let exceptionLog = null;
  if (requestId) {
    const evs = await query([{ key: "$metadata.requestId", type: "string", operation: "eq", value: requestId }]);
    for (const x of evs) {
      if (x.source?.s10 === "req") logLine = x.source;
      else if (typeof x.source?.message === "string" && x.$metadata?.type === "cf-worker") exceptionLog = x.source.message;
    }
  }
  rows.push({
    rid, path: w.event?.path ?? null, outcome: w.outcome ?? null, status: w.event?.response?.status ?? null, eventType: w.eventType ?? null,
    cpuTimeMs: w.cpuTimeMs ?? null, wallTimeMs: w.wallTimeMs ?? null, level: e.source?.level ?? null, exception: w.event?.exception ?? w.exception ?? null,
    timestamp: new Date(e.timestamp).toISOString(), logLine, platformMessage: exceptionLog, matchedFailedProbe: rid ? failed.has(rid) : false,
    probe: rid && failed.has(rid) ? { control: failed.get(rid).control, rep: failed.get(rid).rep, clientStatus: failed.get(rid).status, clientText: failed.get(rid).text } : null,
  });
}
const byOutcome = {};
for (const r of rows) byOutcome[`${r.path ?? "?"} ${r.outcome}`] = (byOutcome[`${r.path ?? "?"} ${r.outcome}`] ?? 0) + 1;
console.log("non-ok events by path/outcome:", JSON.stringify(byOutcome));
const unmatchedFailed = [...failed.keys()].filter((rid) => !rows.some((r) => r.rid === rid));
console.log(`failed probes ${failed.size}; with a non-ok platform event ${failed.size - unmatchedFailed.length}; without one ${unmatchedFailed.length} ${JSON.stringify(unmatchedFailed.slice(0, 5))}`);
for (const r of rows.filter((x) => (args.includes("--all") ? x.rid : x.matchedFailedProbe)).slice(0, 40)) console.log(JSON.stringify({ rid: r.rid, outcome: r.outcome, status: r.status, cpu: r.cpuTimeMs, wall: r.wallTimeMs, isolateFromLog: r.logLine?.isolate ?? null, msg: r.platformMessage, stateFromLog: r.logLine?.state ?? null, cold: r.logLine?.cold ?? null, client: r.probe }));
if (arg("out")) writeFileSync(arg("out"), JSON.stringify({ service: "<worker>", windowMinutes: Number(minutes), failedProbes: failed.size, withPlatformEvent: failed.size - unmatchedFailed.length, unmatchedFailed, nonOkEvents: rows }, null, 1) + "\n");
