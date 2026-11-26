// Round-3 C2 candidate "a fresh-isolate cold start fails": after each forced recycle, send bursts of 16 concurrent `/both` probes for ~10 s and record, per response, the cold flag
// (X-S10-Cold: the first request an isolate handled) and the outcome. Cold probes are the requests that landed on a freshly started isolate (a recycled one is replaced).
// Usage: node scripts/cold-check.mjs --url https://cfnet-s10-c2fix.<domain> --rounds 8 --out out/cold-check.json
import { writeFileSync } from "node:fs";
import { makeClient } from "./client.mjs";
const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const c = await makeClient(arg("url"));
const rounds = Number(arg("rounds", 8));
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const rows = [];
let cold = 0, coldOk = 0, warm = 0, warmOk = 0;
for (let i = 0; i < rounds; i++) {
  const tag = `cold${i}-${Math.random().toString(36).slice(2, 6)}`;
  // spread over isolates first
  await Promise.all(Array.from({ length: 16 }, () => c.get(`/async?ms=100`, { timeoutSec: 15 })));
  const ev = await c.get(`/recycle?rid=${tag}-ev`, { timeoutSec: 12, headers: true });
  const end = Date.now() + 10000;
  const out = [];
  while (Date.now() < end) {
    const rs = await Promise.all(Array.from({ length: 16 }, (_, j) => c.get(`/both?ms=20&rid=${tag}-${out.length}-${j}`, { timeoutSec: 12, headers: true })));
    for (const r of rs) {
      const isCold = r.headers?.["x-s10-cold"] === "1";
      const ok = r.json?.sync === "ok" && r.json?.async === "ok";
      out.push({ cold: isCold, ok, status: r.status, isolate: r.headers?.["x-s10-isolate"] ?? null, text: r.json ? undefined : (r.text ?? "").slice(0, 40) });
      if (r.headers) { if (isCold) { cold++; if (ok) coldOk++; } else { warm++; if (ok) warmOk++; } }
    }
    await sleep(100);
  }
  const row = { round: i, recycled: ev.headers?.["x-s10-isolate"] ?? null, probes: out.length, coldProbes: out.filter((p) => p.cold).length, coldFailed: out.filter((p) => p.cold && !p.ok).length, failed: out.filter((p) => !p.ok).length, noHeaders: out.filter((p) => !p.isolate).length };
  rows.push(row);
  console.log(JSON.stringify(row));
  await sleep(3000);
}
console.log(`cold probes ${cold}, ok ${coldOk}; warm probes ${warm}, ok ${warmOk}`);
writeFileSync(arg("out", "out/cold-check.json"), JSON.stringify({ when: new Date().toISOString(), coldProbes: cold, coldOk, warmProbes: warm, warmOk, rows }, null, 1) + "\n");
