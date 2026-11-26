// Round-3 review: second stage of the C2 attribution. For every failure of a c2-telemetry JSON, the history of its isolate in Workers Logs:
// was the isolate the "hit" isolate of ANOTHER attempt/rep (a stuck call or forced recycle ran on it earlier), was it already `suspect`/`dead` in an earlier log line,
// and how long before the failure. A failure on an isolate that was itself recycled/suspect earlier is a bystander of THAT isolate's recycle, not neighbour harm;
// a failure on an isolate that never had a stuck call, a recycle or a non-ok state would be neighbour harm. Usage: node scripts/c2-isolate-history.mjs <worker> <window-minutes> <telemetry.json> --out <file>
import { readFileSync, writeFileSync } from "node:fs";
import { accountId, cfApiRaw } from "@cfnet/spikes-shared/lib/cloudflare.mjs";
const [service, minutes, tfile] = process.argv.slice(2);
const args = process.argv.slice(5);
const outFile = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
const T = JSON.parse(readFileSync(tfile, "utf8"));
const from = Date.now() - Number(minutes) * 60000, to = Date.now() + 60000;
async function all(filters) {
  const out = []; let offset;
  for (let p = 0; p < 200; p++) {
    const body = { queryId: `h-${service}`, view: "events", limit: 100, timeframe: { from, to }, parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: service }, ...filters], filterCombination: "and" }, ...(offset ? { offset } : {}) };
    let r;
    for (let a = 0; ; a++) { try { r = await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body }); break; } catch (e) { if (a >= 6) throw e; await new Promise((s) => setTimeout(s, 2000 * (a + 1))); } }
    await new Promise((s) => setTimeout(s, 250));
    const ev = r.result?.events?.events ?? [];
    out.push(...ev);
    if (ev.length < 100) break;
    offset = ev[ev.length - 1].$metadata.id;
  }
  return out;
}
const lines = (await all([{ key: "s10", type: "string", operation: "eq", value: "req" }])).map((e) => ({ t: e.timestamp, ...e.source })).filter((x) => x.isolate);
console.log(`${lines.length} request log lines`);
const nonOk = await all([{ key: "$workers.outcome", type: "string", operation: "neq", value: "ok" }]);
const memEv = nonOk.filter((e) => e.$workers?.outcome === "exceededMemory").map((e) => ({ t: e.timestamp, rid: e.$workers?.event?.search?.rid ?? null }));
const byIso = new Map();
for (const l of lines) { if (!byIso.has(l.isolate)) byIso.set(l.isolate, []); byIso.get(l.isolate).push(l); }
for (const v of byIso.values()) v.sort((a, b) => a.t - b.t);
const ridT = new Map(nonOk.map((e) => [e.$workers?.event?.search?.rid, e.timestamp]));
const stuckIso = new Map(lines.filter((l) => /-stuck$/.test(l.rid ?? "")).map((l) => [l.rid, l.isolate]));
const rows = T.failures.map((f) => {
  const hitFromLog = f.stuckRid ? stuckIso.get(f.stuckRid) ?? null : f.hitIsolate;
  const t = ridT.get(f.rid) ?? null;
  const hist = f.isolate ? byIso.get(f.isolate) ?? [] : [];
  const earlier = t ? hist.filter((l) => l.t < t - 1) : [];
  const stuckBefore = earlier.filter((l) => /-stuck$/.test(l.rid ?? "") || /^c2[bc]/.test(l.rid ?? "") && /-(ev|event|recycle|stuck)/.test(l.rid ?? ""));
  const badState = earlier.filter((l) => l.state && l.state !== "ok");
  let cls;
  if (!f.isolate) cls = "unattributed (no log line for the request)";
  else if (hitFromLog && f.isolate === hitFromLog) cls = "on its own hit isolate";
  else if (!hitFromLog) cls = "isolate known, hit isolate unknown";
  else if (stuckBefore.length || badState.length) cls = "on an isolate that was itself a hit/suspect earlier (bystander of that isolate's recycle)";
  else cls = "NEIGHBOUR? isolate with no earlier stuck call or non-ok state";
  return { rid: f.rid, group: f.group, source: f.source, isolate: f.isolate, hitIsolate: hitFromLog, telemetryHitIsolate: f.hitIsolate, failureAt: t ? new Date(t).toISOString() : null, isolateRequestsBefore: earlier.length, stuckCallsBefore: stuckBefore.map((l) => l.rid), nonOkStatesBefore: [...new Set(badState.map((l) => l.state))], classification: cls };
});
const count = (p) => rows.filter((r) => r.classification.startsWith(p)).length;
const summary = { failures: rows.length, unattributed: count("unattributed"), onOwnHitIsolate: count("on its own"), isolateKnownHitUnknown: count("isolate known"), onIsolateThatWasHitOrSuspectEarlier: count("on an isolate"), neighbourCandidates: count("NEIGHBOUR"), memoryEventsInWindow: memEv.length };
console.log(JSON.stringify(summary, null, 1));
for (const r of rows.filter((x) => x.classification.startsWith("NEIGHBOUR"))) console.log(JSON.stringify(r));
if (outFile) writeFileSync(outFile, JSON.stringify({ summary, rows }, null, 1) + "\n");
// Extra: does the failing isolate disappear afterwards (it was the one recycled), and when did it last carry a stuck call?
const ex = rows.map((r) => {
  const t = r.failureAt ? Date.parse(r.failureAt) : null;
  const hist = r.isolate ? byIso.get(r.isolate) ?? [] : [];
  const after = t ? hist.filter((l) => l.t > t + 1500) : [];
  const stuckLines = hist.filter((l) => /-stuck$/.test(l.rid ?? ""));
  const lastStuck = t ? stuckLines.filter((l) => l.t < t).map((l) => Math.round((t - l.t) / 1000)).sort((a, b) => a - b)[0] ?? null : null;
  const nextStuck = t ? stuckLines.filter((l) => l.t > t).map((l) => Math.round((l.t - t) / 1000)).sort((a, b) => a - b)[0] ?? null : null;
  return { rid: r.rid, isolateSeenAfter: after.length, secSinceLastStuckCallOnIt: lastStuck, secToNextStuckCallOnIt: nextStuck };
});
if (outFile) writeFileSync(outFile.replace(/\.json$/, "-extra.json"), JSON.stringify(ex, null, 1) + "\n");
console.log(JSON.stringify(ex.slice(0, 41).map((x) => [x.rid.slice(-9), x.isolateSeenAfter, x.secSinceLastStuckCallOnIt, x.secToNextStuckCallOnIt])));
