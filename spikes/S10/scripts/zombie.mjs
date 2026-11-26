// Orphan-drain test (local, deterministic): a "zombie" holder starts a 500 ms managed call and its request ends at once (no heartbeat, no release hook:
// what a cancelled request context leaves behind). Normal calls that follow must wait for the drain and then succeed; without the drain they would wait for the
// hold timeout. Usage: node scripts/zombie.mjs [--reps 5]
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";
const reps = Number(process.argv.includes("--reps") ? process.argv[process.argv.indexOf("--reps") + 1] : 5);
const d = await startDev({ mode: "mutexfifo", trace: "1", port: 8810 });
const c = await makeClient(d.base);
const rows = [];
try {
  await c.get("/async?ms=20");
  for (let i = 0; i < reps; i++) {
    const z = await c.get("/async?ms=500&zombie=1&ht=5000&lt=8000", { timeoutSec: 10 });
    const t0 = performance.now();
    const rs = await Promise.all([1, 2, 3].map(() => c.get("/async?ms=50&lt=8000&ht=5000", { timeoutSec: 12 })));
    rows.push({ zombie: z.status, waitedMs: Math.round(performance.now() - t0), statuses: rs.map((r) => r.status) });
    console.log(`rep ${i}: zombie ${z.status}; 3 normal calls -> ${rs.map((r) => r.status)} after ${Math.round(performance.now() - t0)} ms`);
  }
  const info = await (await fetch(d.base + "/info")).json();
  console.log("lock stats", JSON.stringify(info.lock.stats), "managed", JSON.stringify(info.managed), "held", JSON.stringify(info.lock.held));
} finally { stopDev(d); }
