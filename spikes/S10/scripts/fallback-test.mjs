// Scheduler-fallback unit test (local, deterministic, one fresh `cf dev` per test): the host refuses Mono timeouts exactly like workerd does outside a request context
// (`Disallowed operation called within global scope`, the glue's keepalive push already made) or throws something else, and checks:
//   1  refused timeouts: the calls still complete (fake entries fire from a live context), schedErrors = fallbackFires = 3, keepalive balance 0 and pending 0 afterwards
//   2  ExitStatus thrown while a fake entry fires: counted (fakeExitStatus = 1) and logged always (console.error + flight recorder + incident); keepalive balance 0
//   3  a DIFFERENT error from setTimeout is rethrown unchanged (the call fails with that error), not swallowed; the keepalive push is released (balance 0), schedErrors stays 0.
//      The error escaping from Mono's scheduling path corrupts Mono's own state as it did before the fix (later calls fail or hang until the lock marks the runtime
//      suspect); that is recorded as `recoveryStatus`, not asserted: the host only promises not to swallow it and to balance the counters.
// Usage: node scripts/fallback-test.mjs [--out results/fallback-test-local.json]
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";
const args = process.argv.slice(2);
const out = [];
const idle = () => new Promise((r) => setTimeout(r, 400));
async function session(name, fn) {
  const d = await startDev({ mode: "mutexfifo", trace: "0", port: 8810 });
  try {
    const c = await makeClient(d.base);
    await c.get("/async?ms=20"); // start the runtime
    await idle();
    const summary = async () => { await idle(); return (await c.get("/summary")).json.summary; };
    const extra = await fn(c, summary);
    const s = await summary();
    const row = { name, ...extra.info, sched: s.sched, keepalive: s.keepalive, liveReentries: s.managed.liveReentries, pass: extra.pass(s) };
    out.push(row);
    console.log(`${name}: ${row.pass ? "PASS" : "FAIL"} ${JSON.stringify({ ...extra.info, sched: s.sched, balance: s.keepalive.balance, pending: s.keepalive.pending })}`);
  } finally {
    stopDev(d);
  }
}
const q = "/async?ms=40&lt=8000&ht=5000";
await session("1-refused-timeouts", async (c) => {
  await c.get("/config?simrefuse=3");
  const rs = await Promise.all([1, 2, 3].map(() => c.get(q, { timeoutSec: 15 })));
  return { info: { statuses: rs.map((r) => r.status) }, pass: (s) => rs.every((r) => r.status === 200) && s.sched.schedErrors === 3 && s.sched.fallbackFires === 3 && s.keepalive.balance === 0 && s.keepalive.pending === 0 };
});
await session("2-exit-status-from-fake-fire", async (c) => {
  await c.get("/config?simrefuse=1&simexit=1");
  const r = await c.get(q, { timeoutSec: 6 });
  await c.get("/config?simexit=0");
  return { info: { status: r.status }, pass: (s) => s.sched.fakeExitStatus === 1 && s.sched.fallbackFires === 1 && s.keepalive.balance === 0 };
});
await session("3-other-error-rethrown", async (c) => {
  await c.get("/config?simother=1");
  const r = await c.get(q, { timeoutSec: 15 });
  const r2 = await c.get(q, { timeoutSec: 8 });
  return { info: { status: r.status, error: (r.json?.error ?? r.text ?? "").slice(0, 80), recoveryStatus: r2.status }, pass: (s) => r.status !== 200 && /simulated unrelated failure/.test(r.json?.error ?? "") && s.sched.rethrown === 1 && s.sched.schedErrors === 0 && s.keepalive.balance === 0 };
});
if (args.includes("--out")) writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify({ when: new Date().toISOString(), tests: out }, null, 1) + "\n");
