// Live-holder test (round-2 review item 3): a LIVE holder must never be released. The holder's managed call reaches `hostDelay` (called by C# after
// `await Task.Delay`) where the host blocks the isolate's event loop for STALL ms (a CPU stall) and then awaits a JS timer or a real `fetch`: during that await Mono
// has no pending entry, and the stall silences the holder's heartbeat for longer than `holderStaleMs`. Normal calls wait behind it.
// Assertion: no second managed call starts before the first completes: `reentries` = 0 and `maxActive` = 1 at the managed boundary (S10 has no managed
// code of its own, so the counter sits where the host calls into .NET), no failures, no orphan release.
// The same test with the old rule (`om=legacy`, heartbeat silence alone) is run to show that it would release a live holder.
// Usage: node scripts/stall.mjs [--stall 500] [--bursts 5] [--k 3] [--out results/stall-local.json]
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const stall = Number(arg("stall", 500));
const bursts = Number(arg("bursts", 5));
const k = Number(arg("k", 3));
const rows = [];
for (const io of ["timer", "fetch"]) {
  for (const om of ["legacy", "ontime"]) {
    const d = await startDev({ mode: "mutexfifo", trace: "0", port: 8810 });
    try {
      const c = await makeClient(d.base);
      await c.get("/async?ms=20"); // start the runtime
      await c.get(`/config?io=${io}&stall=${stall}&om=${om}&lt=20000&ht=20000`);
      const statuses = [];
      for (let n = 0; n < bursts; n++) {
        const rs = await Promise.all(Array.from({ length: k }, () => c.get(`/async?ms=50&b=st-${io}-${om}-${n}`, { timeoutSec: 20 })));
        statuses.push(rs.map((r) => r.status));
      }
      const info = (await c.get("/info")).json;
      const row = { io, orphanMode: om, stallMs: stall, k, bursts, failures: statuses.flat().filter((s) => s !== 200).length, requests: statuses.flat().length, maxActive: info.managed.maxActive, reentries: info.managed.reentries, orphans: info.lock.stats.orphans, orphanReleases: info.lock.stats.orphanReleases, orphanCleared: info.lock.stats.orphanCleared };
      row.pass = row.reentries === 0 && row.maxActive === 1 && row.failures === 0 && row.orphanReleases === 0;
      rows.push(row);
      console.log(`io=${io} rule=${om}: ${row.requests - row.failures}/${row.requests} OK; maxActive ${row.maxActive}, re-entries ${row.reentries}; orphans ${row.orphans}, released ${row.orphanReleases}, cleared ${row.orphanCleared} => ${row.pass ? "PASS (live holder never released)" : "FAIL"}`);
    } finally {
      stopDev(d);
    }
  }
}
if (arg("out")) writeFileSync(arg("out"), JSON.stringify({ when: new Date().toISOString(), rows }, null, 1) + "\n");
