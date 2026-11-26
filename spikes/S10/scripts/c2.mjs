// Round-3 C2: trace the failures of the deployed stateless stuck-holder run, and tell apart the candidate causes with three controls (3 reps each):
//   a  stuck holder, RECYCLE=0 (suspect fail-fast only; no self-kill)           -> Worker cfnet-s10-c2nr
//   b  forced recycle WITHOUT any stuck holder (the S8 JS-allocation path)      -> Worker cfnet-s10-c2nr (the route /recycle works whatever RECYCLE is)
//   c  the full path: stuck holder -> suspect -> recycle (RECYCLE=1)            -> Worker cfnet-s10-c2
// Every response carries X-S10-Isolate / -N / -Cold / -State (module-scope isolate id, requests handled, first request, runtime state); platform error pages
// (1101/1102) carry none, those probes are matched to Workers Logs events by their `rid` afterwards (scripts/c2-telemetry.mjs).
// Per rep: a warm-up (6 bursts of K=16 to spread over isolates, then a 20 s probe stream), the event, then a 40 s probe stream. A probe is `/both` (a sync call, then an
// async call raced against a 3 s timer). The stuck call is sent as a streaming response so that its headers name the isolate that holds it.
// Usage: node scripts/c2.mjs --url https://cfnet-s10-c2.<domain> --control c --reps 3 --out out/c2-c.json
import { writeFileSync } from "node:fs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const control = arg("control", "c");
const reps = Number(arg("reps", 3));
const WARM_S = Number(arg("warm", 20));
const OBS_S = Number(arg("observe", 40));
const c = await makeClient(arg("url"));
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const hdr = (r) => ({ isolate: r.headers?.["x-s10-isolate"] ?? null, n: r.headers?.["x-s10-n"] != null ? Number(r.headers["x-s10-n"]) : null, cold: r.headers?.["x-s10-cold"] === "1", state: r.headers?.["x-s10-state"] ?? null });
const rows = [];

for (let rep = 0; rep < reps; rep++) {
  const tag = `c2${control}${rep}-${Math.random().toString(36).slice(2, 6)}`;
  let seq = 0;
  const probes = [];
  const t0 = Date.now();
  const probe = async () => {
    const rid = `${tag}-p${++seq}`;
    const sentAt = Date.now() - t0;
    const r = await c.get(`/both?ms=20&rid=${rid}`, { timeoutSec: 12, headers: true });
    const h = hdr(r);
    const ok = r.json?.sync === "ok" && r.json?.async === "ok";
    probes.push({ rid, sentAtMs: sentAt, status: r.status, ok, isolate: h.isolate ?? r.json?.isolate ?? null, n: h.n, cold: h.cold, state: h.state, sync: r.json?.sync ?? null, async: r.json?.async ?? null, text: r.json ? undefined : (r.text ?? "").slice(0, 60), ms: r.ms });
  };
  const stream = async (seconds, label) => {
    const end = Date.now() + seconds * 1000;
    const inflight = [];
    while (Date.now() < end) {
      inflight.push(probe());
      await sleep(120);
    }
    await Promise.all(inflight);
    console.log(`  rep ${rep} ${label}: ${probes.length} probes so far`);
  };
  // warm-up: spread over isolates
  for (let i = 0; i < 6; i++) await Promise.all(Array.from({ length: 16 }, () => c.get(`/async?ms=100&rid=${tag}-w${i}`, { timeoutSec: 15 })));
  await stream(WARM_S, "warm-up");
  const eventAt = Date.now() - t0;
  let eventInfo = { control };
  if (control === "b") {
    const r = await c.get(`/recycle?rid=${tag}-event`, { timeoutSec: 12, headers: true });
    eventInfo = { control, recycledIsolate: hdr(r).isolate ?? r.json?.isolate ?? null, status: r.status };
  } else {
    const q = "lt=2000&ht=2000&stale=1000";
    const stuck = c.get(`/stuck?stream=1&${q}&b=${tag}&rid=${tag}-stuck`, { abortAfterMs: 1000, headers: true });
    await sleep(300);
    const normals = await Promise.all([1, 2].map((i) => c.get(`/async?ms=50&${q}&b=${tag}&rid=${tag}-n${i}`, { timeoutSec: 15, headers: true })));
    const sr = await stuck;
    eventInfo = {
      control,
      stuckIsolate: hdr(sr).isolate,
      stuckStatus: sr.status,
      normals: normals.map((r) => ({ status: r.status, isolate: hdr(r).isolate ?? r.json?.isolate ?? null, state: hdr(r).state, arrived: r.json?.arrived, text: r.json ? (r.json.error ?? "").slice(0, 70) : (r.text ?? "").slice(0, 40) })),
    };
  }
  console.log(`  rep ${rep} event: ${JSON.stringify(eventInfo)}`);
  await stream(OBS_S, "observation");
  // classification
  const before = probes.filter((p) => p.sentAtMs < eventAt);
  const after = probes.filter((p) => p.sentAtMs >= eventAt);
  const goodBefore = new Set(before.filter((p) => p.ok && p.isolate).map((p) => p.isolate));
  const hit = eventInfo.stuckIsolate ?? eventInfo.recycledIsolate ?? null;
  const failedAfter = after.filter((p) => !p.ok);
  const byIso = {};
  for (const p of after) {
    const k = p.isolate ?? "(no headers)";
    const e = (byIso[k] ??= { probes: 0, ok: 0, fail: 0, states: {}, cold: 0, firstFailMs: null, goodBefore: goodBefore.has(k) });
    e.probes++; p.ok ? e.ok++ : e.fail++; e.states[p.state ?? "-"] = (e.states[p.state ?? "-"] ?? 0) + 1; if (p.cold) e.cold++;
    if (!p.ok && e.firstFailMs == null) e.firstFailMs = p.sentAtMs - eventAt;
  }
  const neighbourFailed = failedAfter.filter((p) => p.isolate && p.isolate !== hit);
  const unattributed = failedAfter.filter((p) => !p.isolate);
  const row = {
    control, rep, tag, eventAtMs: eventAt, event: eventInfo, hitIsolate: hit, isolatesGoodBefore: goodBefore.size,
    probesAfter: after.length, failedAfter: failedAfter.length,
    failedOnHitIsolate: failedAfter.filter((p) => p.isolate && p.isolate === hit).length,
    failedOnNeighbourIsolates: neighbourFailed.length, failedWithoutHeaders: unattributed.length,
    coldProbesAfter: after.filter((p) => p.cold).length, coldFailed: failedAfter.filter((p) => p.cold).length,
    perIsolateAfter: byIso, failedProbes: failedAfter, probes,
  };
  rows.push(row);
  console.log(`rep ${rep} (${control}): hit ${hit}; probes after ${after.length}, failed ${failedAfter.length} = on hit isolate ${row.failedOnHitIsolate}, on neighbour isolates ${row.failedOnNeighbourIsolates}, without headers (platform text) ${row.failedWithoutHeaders}; cold probes ${row.coldProbesAfter} (failed ${row.coldFailed})`);
  writeFileSync(arg("out", "out/c2.json"), JSON.stringify({ when: new Date().toISOString(), control, worker: arg("url").replace(/https:\/\/([^.]+)\..*/, "$1"), rows }, null, 1) + "\n");
  await sleep(15000);
}
