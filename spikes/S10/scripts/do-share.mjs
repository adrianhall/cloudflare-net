// Two Durable Object instances in ONE isolate (round-2 review item 4a; S2 saw 2 of 90 DO activations share an isolate). Locally `cf dev` runs every DO of
// the Worker in one isolate, so two DO names overlap in the same isolate. K requests to each of two DO names are issued together; mode pump (no lock) vs
// mutexfifo (lock). Usage: node scripts/do-share.mjs [--bursts 20] [--k 4] [--out results/do-share-local.json]
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const bursts = Number(arg("bursts", 20));
const k = Number(arg("k", 4));
const rows = [];
for (const mode of ["pump", "mutexfifo"]) {
  for (const via of ["rpc", "fetch"]) {
    const d = await startDev({ mode, trace: "0", port: 8810 });
    try {
      const c = await makeClient(d.base);
      const names = ["share-a", "share-b"];
      for (const n of names) await c.get(`/do/${n}/async?ms=20&via=${via}`); // warm both
      let ok = 0, total = 0, okBursts = 0;
      const isolates = new Set();
      for (let b = 0; b < bursts; b++) {
        const rs = await Promise.all(names.flatMap((n) => Array.from({ length: k }, () => c.get(`/do/${n}/async?ms=100&via=${via}&b=sh-${b}`, { timeoutSec: 8 }))));
        total += rs.length;
        ok += rs.filter((r) => r.status === 200).length;
        rs.forEach((r) => r.json?.isolate && isolates.add(r.json.isolate));
        if (rs.every((r) => r.status === 200)) okBursts++;
      }
      const row = { mode, via, doInstances: 2, k, bursts, okBursts, requestsOk: ok, requests: total, isolatesSeen: [...isolates].length };
      rows.push(row);
      console.log(`${mode} via ${via}: 2 DO names x K=${k}: ${okBursts}/${bursts} bursts OK, ${ok}/${total} requests; isolate ids seen ${row.isolatesSeen}`);
    } finally {
      stopDev(d);
    }
  }
}
if (arg("out")) writeFileSync(arg("out"), JSON.stringify({ when: new Date().toISOString(), rows }, null, 1) + "\n");
