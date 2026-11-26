// Round-3 C2 telemetry: attribute EVERY failed request of c2.mjs / stuck-deployed.mjs runs to an isolate through Workers Logs.
// A failed request has a `rid` (every request and probe carries ?rid=; the handler logs {"s10":"req","rid","isolate","n","cold","state"} when it starts).
//   Stage 1: all NON-ok invocation events of the Worker in the window (`$workers.outcome != ok`): outcome, CPU/wall, status, rid, requestId.
//   Stage 2: for each such request the events with the same `$metadata.requestId`: the log line names the isolate that ran it, even when the client got a platform error page.
// The "hit isolate" of an attempt/rep is where its stuck call (or forced recycle) ran: from the response headers (c2.mjs) or from the log line of the `<rid>-stuck` request (stuck-deployed.mjs).
// A failure on the hit isolate is a bystander of the (intended) recycle or of the stuck holder; a failure on ANOTHER isolate would be neighbour harm; a failure whose isolate cannot be
// determined is reported as unattributed (never counted as harm-free).
// Needs the repo `.env` API token (Workers Observability read), loaded by the shared lib. Usage:
//   node scripts/c2-telemetry.mjs <worker-name> <window-minutes> out/a.json[,out/b.json,...] --out results/c2h-telemetry.json
import { readFileSync, writeFileSync } from "node:fs";
import { accountId, cfApiRaw } from "@cfnet/spikes-shared/lib/cloudflare.mjs";

const [service, minutes, files] = process.argv.slice(2);
const args = process.argv.slice(5);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const runs = files.split(",").map((f) => ({ f, d: JSON.parse(readFileSync(f, "utf8")) }));
const from = Date.now() - Number(minutes) * 60 * 1000;
const to = Date.now() + 60000;
async function query(filters, limit = 100) {
  const out = [];
  let offset;
  for (let page = 0; page < 40; page++) {
    const body = { queryId: `c2-${service}`, view: "events", limit, timeframe: { from, to }, parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: service }, ...filters], filterCombination: "and" }, ...(offset ? { offset } : {}) };
    let r;
    for (let attempt = 0; ; attempt++) {
      try { r = await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body }); break; } catch (e) { if (attempt >= 5) throw e; await new Promise((res) => setTimeout(res, 2000 * (attempt + 1))); } // 403 under a burst of queries: back off
    }
    await new Promise((res) => setTimeout(res, 250));
    const events = r.result?.events?.events ?? [];
    out.push(...events);
    if (events.length < limit) break;
    offset = events[events.length - 1].$metadata.id;
  }
  return out;
}
// 1. the failed requests of the runs
const failed = new Map(); // rid -> { source, hit (isolate id or null), group (attempt/rep tag), kind }
for (const { f, d } of runs) {
  const name = f.replace(/^.*\//, "");
  if (d.rows?.[0]?.failedProbes) {
    // c2.mjs output
    for (const row of d.rows) for (const p of row.failedProbes) failed.set(p.rid, { source: name, group: `rep ${row.rep}`, hit: row.hitIsolate, kind: "probe", clientStatus: p.status, clientText: p.text, headerIsolate: p.isolate });
  } else if (d.rows?.[0]?.normal) {
    // stuck-deployed.mjs output
    for (const row of d.rows) {
      row.normal.forEach((n, i) => { if (n.status !== 200) failed.set(`${row.rid}-n${i + 1}`, { source: name, group: `attempt ${row.attempt}`, stuckRid: `${row.rid}-stuck`, kind: "normal", clientStatus: n.status, clientText: n.reason }); });
      for (const p of row.probes) for (const rid of p.badRids ?? []) failed.set(rid, { source: name, group: `attempt ${row.attempt}`, stuckRid: `${row.rid}-stuck`, kind: "probe" });
    }
  }
}
console.log(`${failed.size} failed requests in ${runs.length} run file(s)`);
// 2. platform events
const nonOk = await query([{ key: "$workers.outcome", type: "string", operation: "neq", value: "ok" }]);
console.log(`${nonOk.length} non-ok invocation events for ${service} in the last ${minutes} min`);
const isoOfRid = new Map(); // rid -> { isolate, state, cold, outcome, ... }
const eventByRid = new Map();
for (const e of nonOk) {
  const w = e.$workers ?? {};
  const rid = w.event?.search?.rid ?? null;
  if (!rid) continue;
  const needed = failed.has(rid) || [...failed.values()].some((v) => v.stuckRid === rid);
  if (!needed) continue;
  let logLine = null, platformMessage = null;
  const requestId = e.$metadata?.requestId;
  if (requestId) {
    for (const x of await query([{ key: "$metadata.requestId", type: "string", operation: "eq", value: requestId }])) {
      if (x.source?.s10 === "req") logLine = x.source;
      else if (typeof x.source?.message === "string" && x.$metadata?.type === "cf-worker") platformMessage = x.source.message;
    }
  }
  eventByRid.set(rid, { rid, path: w.event?.path ?? null, outcome: w.outcome ?? null, status: w.event?.response?.status ?? null, cpuTimeMs: w.cpuTimeMs ?? null, wallTimeMs: w.wallTimeMs ?? null, timestamp: new Date(e.timestamp).toISOString(), isolate: logLine?.isolate ?? null, state: logLine?.state ?? null, cold: logLine?.cold ?? null, platformMessage });
}
// 3. attribute
const rows = [];
for (const [rid, v] of failed) {
  const ev = eventByRid.get(rid) ?? null;
  const isolate = ev?.isolate ?? v.headerIsolate ?? null;
  const hit = v.hit ?? (v.stuckRid ? eventByRid.get(v.stuckRid)?.isolate ?? null : null);
  let cls;
  if (!isolate) cls = "unattributed";
  else if (!hit) cls = "isolate known, hit isolate unknown";
  else if (isolate === hit) cls = "on the hit isolate (bystander)";
  else cls = "ON ANOTHER ISOLATE (possible neighbour harm)";
  rows.push({ rid, ...v, outcome: ev?.outcome ?? null, status: ev?.status ?? null, wallTimeMs: ev?.wallTimeMs ?? null, cpuTimeMs: ev?.cpuTimeMs ?? null, platformMessage: ev?.platformMessage ?? null, isolate, hitIsolate: hit, attribution: cls });
}
const count = (f) => rows.filter(f).length;
const summary = {
  failedRequests: rows.length,
  withPlatformEvent: count((r) => r.outcome),
  byOutcome: Object.fromEntries([...new Set(rows.map((r) => r.outcome ?? "(no non-ok platform event)"))].map((o) => [o, count((r) => (r.outcome ?? "(no non-ok platform event)") === o)])),
  attributedToAnIsolate: count((r) => r.isolate),
  unattributed: count((r) => !r.isolate),
  onHitIsolate: count((r) => r.attribution.startsWith("on the hit")),
  onAnotherIsolate: count((r) => r.attribution.startsWith("ON ANOTHER")),
  isolateKnownHitUnknown: count((r) => r.attribution.startsWith("isolate known")),
};
console.log(JSON.stringify(summary, null, 1));
for (const r of rows.filter((x) => !x.attribution.startsWith("on the hit")).slice(0, 15)) console.log(JSON.stringify({ rid: r.rid, kind: r.kind, outcome: r.outcome, isolate: r.isolate, hit: r.hitIsolate, attribution: r.attribution, client: r.clientText ?? r.clientStatus }));
if (arg("out")) writeFileSync(arg("out"), JSON.stringify({ service: "<worker>", windowMinutes: Number(minutes), summary, failures: rows }, null, 1) + "\n");
