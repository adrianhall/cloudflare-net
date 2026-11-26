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
for (let n = 0; n < attempts; n++) {
  const b = `sd-${Math.random().toString(36).slice(2, 8)}`;
  const [a, x, y] = await Promise.all([
    c.get(`/stuck?b=${b}&${q}`, { abortAfterMs: 1000 }),
    (async () => { await sleep(300); return c.get(`/async?ms=50&b=${b}&${q}`, { timeoutSec: 15 }); })(),
    (async () => { await sleep(320); return c.get(`/async?ms=50&b=${b}&${q}`, { timeoutSec: 15 }); })(),
  ]);
  const reasons = [x, y].map((r) => /CFW:([a-z-]+)/.exec(r.json?.error ?? "")?.[1] ?? null);
  const coLocated = reasons.some(Boolean) || [x, y].some((r) => r.json?.arrived >= 2);
  const row = { attempt: n, stuckStatus: a.status, stuckBody: a.json?.error?.slice(0, 120) ?? a.text?.slice(0, 80) ?? null, normal: [x, y].map((r) => ({ status: r.status, ms: r.ms, reason: /CFW:([a-z-]+)/.exec(r.json?.error ?? "")?.[1] ?? r.json?.error?.slice(0, 60) ?? r.text?.slice(0, 40), arrived: r.json?.arrived })), coLocated, probes: [] };
  if (coLocated) {
    for (const w of [0, 2, 5, 10, 20]) {
      await sleep(w === 0 ? 0 : w * 1000 - (row.probes.length ? row.probes[row.probes.length - 1].afterSec * 1000 : 0));
      const rs = await Promise.all(Array.from({ length: 6 }, () => c.get("/both?ms=20", { timeoutSec: 12 })));
      row.probes.push({ afterSec: w, ok: rs.filter((r) => r.json?.sync === "ok" && r.json?.async === "ok").length, n: 6, bad: rs.filter((r) => !(r.json?.sync === "ok" && r.json?.async === "ok")).map((r) => (r.json ? `${r.json.sync}/${r.json.async}` : `${r.status} ${r.text ?? ""}`.slice(0, 40))) });
    }
  }
  rows.push(row);
  console.log(`attempt ${n}: stuck ${a.status}; normal ${row.normal.map((r) => r.status + (r.reason ? "(" + r.reason + ")" : "")).join(", ")}; co-located ${coLocated}${coLocated ? "; probes " + row.probes.map((p) => `${p.ok}/${p.n}`).join(" ") : ""}`);
  writeFileSync(arg("out", "out/stuck-deployed.json"), JSON.stringify({ when: new Date().toISOString(), rows }, null, 1) + "\n");
}
