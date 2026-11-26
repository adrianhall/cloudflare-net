// Stuck holder on a deployed STATELESS Worker (review item 5; the isolate cannot be pinned, so co-location is proven by the answer itself):
// a call that never completes (C# CallAsyncImport(-1), the client gives up after 1 s) is followed by two normal calls with short timeouts (lt=2000, ht=2000).
// A CFW 503 (`lock-timeout` / `runtime-suspect`) can only come from the isolate that holds the stuck call, so one is proof of co-location. After it:
// probes for ~20 s: do calls succeed again (a recycled isolate answers, S8 JS-allocation trick; bystanders fail with 1102)?
// Usage: node scripts/stuck-deployed.mjs --url https://cfnet-s10-mutexfifo.<domain> [--attempts 10] [--out results/stuck-deployed-worker.json]
import { writeFileSync } from "node:fs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const c = await makeClient(arg("url"));
const attempts = Number(arg("attempts", 10));
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const q = "lt=2000&ht=2000&stale=1000";
const rows = [];
const harvested = [];
const harvest = !args.includes("--no-harvest");
// After a normal call failed (a 1101 hung-cancel or a lock-timeout), sweep /incidents at once: the isolate's flight recorder (lock events, Mono entries, heartbeat/poll gaps)
// is kept for the isolate's life, and the isolate may be recycled by the next attempt. Parallel requests until the co-located isolate answers.
async function sweepIncidents(label, rid) {
  const found = new Map();
  for (let round = 0; round < 8; round++) {
    const rs = await Promise.all(Array.from({ length: 12 }, () => c.get("/incidents", { timeoutSec: 10 })));
    for (const r of rs) if (r.json?.incidents?.length && !found.has(r.json.isolate)) found.set(r.json.isolate, r.json);
    if (found.size) break;
  }
  for (const j of found.values()) harvested.push({ label, rid, isolate: j.isolate, summary: j.summary, incidents: j.incidents });
}
for (let n = 0; n < attempts; n++) {
  const b = `sd-${Math.random().toString(36).slice(2, 8)}`;
  const [a, x, y] = await Promise.all([
    c.get(`/stuck?b=${b}&${q}&rid=${b}-stuck`, { abortAfterMs: 1000 }),
    (async () => { await sleep(300); return c.get(`/async?ms=50&b=${b}&${q}&rid=${b}-n1`, { timeoutSec: 15 }); })(),
    (async () => { await sleep(320); return c.get(`/async?ms=50&b=${b}&${q}&rid=${b}-n2`, { timeoutSec: 15 }); })(),
  ]);
  if (harvest && [x, y].some((r) => (r.status === 500 && !r.json) || /lock-timeout/.test(r.json?.error ?? ""))) await sweepIncidents(`attempt ${n}`, b);
  const reasons = [x, y].map((r) => /CFW:([a-z-]+)/.exec(r.json?.error ?? "")?.[1] ?? null);
  const coLocated = reasons.some(Boolean) || [x, y].some((r) => r.json?.arrived >= 2);
  const row = { attempt: n, rid: b, stuckStatus: a.status, stuckBody: a.json?.error?.slice(0, 120) ?? a.text?.slice(0, 80) ?? null, normal: [x, y].map((r) => ({ status: r.status, ms: r.ms, reason: /CFW:([a-z-]+)/.exec(r.json?.error ?? "")?.[1] ?? r.json?.error?.slice(0, 60) ?? r.text?.slice(0, 40), arrived: r.json?.arrived })), coLocated, probes: [] };
  if (coLocated) {
    for (const w of [0, 2, 5, 10, 20]) {
      await sleep(w === 0 ? 0 : w * 1000 - (row.probes.length ? row.probes[row.probes.length - 1].afterSec * 1000 : 0));
      const rs = await Promise.all(Array.from({ length: 6 }, (_, j) => c.get(`/both?ms=20&rid=${b}-w${w}-${j}`, { timeoutSec: 12, headers: true })));
      row.probes.push({ afterSec: w, ok: rs.filter((r) => r.json?.sync === "ok" && r.json?.async === "ok").length, n: 6, badRids: rs.map((r, j) => ({ r, j })).filter(({ r }) => !(r.json?.sync === "ok" && r.json?.async === "ok")).map(({ j }) => `${b}-w${w}-${j}`), bad: rs.filter((r) => !(r.json?.sync === "ok" && r.json?.async === "ok")).map((r) => (r.json ? `${r.json.sync}/${r.json.async}` : `${r.status} ${r.text ?? ""}`.slice(0, 40))) });
    }
  }
  rows.push(row);
  console.log(`attempt ${n}: stuck ${a.status}; normal ${row.normal.map((r) => r.status + (r.reason ? "(" + r.reason + ")" : "")).join(", ")}; co-located ${coLocated}${coLocated ? "; probes " + row.probes.map((p) => `${p.ok}/${p.n}`).join(" ") : ""}`);
  writeFileSync(arg("out", "out/stuck-deployed.json"), JSON.stringify({ when: new Date().toISOString(), rows, incidents: harvested }, null, 1) + "\n");
}
