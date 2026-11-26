// Abort, overlap-only and stuck-holder scenarios (review items 4b, 4d, 5). Every scenario runs on a FRESH isolate (fresh `cf dev` locally; a fresh DO
// name deployed; a deployed stateless Worker cannot be pinned, so there co-location is proven with the burst's `arrived` counter and unproven repetitions are discarded).
// Usage: node scripts/abort.mjs --local --mode pump|mutexfifo [--targets worker,do-rpc] [--reps 3] [--out results/abort-local-pump.json]
//        node scripts/abort.mjs --url https://cfnet-s10-<mode>.<domain> --mode ... --targets do-rpc[,worker]
// Scenarios (aborts happen while the request is GENUINELY in flight: in the baseline the non-first overlapping requests are already dead after ~5 ms,
// so only the single/sequential scenarios are valid abort tests there; the lock modes keep every request alive, so all of them are):
//   overlap-only      K=4 overlapping 200 ms calls, nobody aborts            (is the plain overlap failure enough to wedge?)
//   single-abort      one 500 ms call, client disconnects at 150 ms          (no overlap at all)
//   owner-abort-seq   one 400 ms call aborted at 100 ms, then one 100 ms call alone at +120 ms
//   holder-abort      K=4 500 ms calls, the first (holder) disconnects at 150 ms
//   waiters-abort     K=4 500 ms calls, the three others disconnect at 150 ms
//   all-abort         K=4 500 ms calls, all disconnect at 150 ms
//   init-abort        COLD isolate (no warm-up): request 1 starts the runtime init and disconnects at 30 ms; requests 2-4 (100 ms calls) arrive 5 ms later and await the shared init promise
//   stuck-holder      (lock modes) a call that never completes (C# CallAsyncImport(-1)), then normal calls with short lock/hold timeouts; deployed DO runs RECYCLE=1
// After each scenario: probes (`/both`: a sync call, then an async call raced against a 3 s timer) at +0, 1, 3 and 6 s.
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";
import { makeClient } from "./client.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const mode = arg("mode", "pump");
const targets = arg("targets", "worker").split(",");
const reps = Number(arg("reps", 3));
const local = args.includes("--local");
const port = Number(arg("port", 8810));
const runId = Math.random().toString(36).slice(2, 7);
const only = arg("scenarios", "overlap-only,single-abort,owner-abort-seq,holder-abort,waiters-abort,all-abort").split(",");
const sleep = (t) => new Promise((r) => setTimeout(r, t));
let dev;
const rows = [];

async function fresh(label) {
  if (local) {
    if (dev) stopDev(dev);
    dev = await startDev({ mode, trace: "0", port });
    return { c: await makeClient(dev.base), doName: `a-${label}` };
  }
  return { c: await makeClient(arg("url")), doName: `s10-a-${mode}-${runId}-${label}` };
}
const P = (target, doName, route, q = "") => (target === "worker" ? `/${route}?${q}` : `/do/${doName}/${route}?${q}&via=${target === "do-rpc" ? "rpc" : "fetch"}`);

async function probes(c, target, doName, waits = [0, 1000, 3000, 6000]) {
  const out = [];
  for (const w of waits) {
    await sleep(w);
    const n = !local && target === "worker" ? 6 : 1; // deployed stateless: several samples so that more than one isolate is looked at
    const rs = await Promise.all(Array.from({ length: n }, (_, i) => c.get(P(target, doName, "both", "ms=20"), { timeoutSec: 12 })));
    out.push({ afterMs: w, ok: rs.filter((r) => r.json?.sync === "ok" && r.json?.async === "ok").length, n, isolates: [...new Set(rs.map((r) => r.json?.isolate).filter(Boolean))], bad: rs.filter((r) => !(r.json?.sync === "ok" && r.json?.async === "ok")).map((r) => (r.json ? `${r.json.sync}/${r.json.async}` : `${r.status} ${r.text ?? ""}`.slice(0, 60))) });
  }
  return out;
}

for (const target of targets) {
  for (const sc of only) {
    for (let rep = 0; rep < reps; rep++) {
      const { c, doName } = await fresh(`${target}-${sc}-${rep}`);
      const b = `ab-${runId}-${target}-${sc}-${rep}`;
      const g = (route, q, o) => c.get(P(target, doName, route, `${q}&b=${b}`), o);
      if (sc !== "init-abort") await g("async", "ms=20"); // warm (not for init-abort: that scenario needs the cold start)
      let burst = [];
      const t0 = performance.now();
      if (sc === "overlap-only") burst = await Promise.all(Array.from({ length: 4 }, () => g("async", "ms=200", { timeoutSec: 10 })));
      else if (sc === "single-abort") burst = [await g("async", "ms=500", { abortAfterMs: 150 })];
      else if (sc === "owner-abort-seq") {
        const a = g("async", "ms=400", { abortAfterMs: 100 });
        await sleep(120);
        const bb = g("async", "ms=100", { timeoutSec: 10 });
        burst = await Promise.all([a, bb]);
      } else if (sc === "holder-abort") burst = await Promise.all([g("async", "ms=500", { abortAfterMs: 150 }), ...Array.from({ length: 3 }, () => g("async", "ms=500", { timeoutSec: 15 }))]);
      else if (sc === "waiters-abort") burst = await Promise.all([g("async", "ms=500", { timeoutSec: 15 }), ...Array.from({ length: 3 }, () => g("async", "ms=500", { abortAfterMs: 150 }))]);
      else if (sc === "init-abort") {
        const first = g("async", "ms=100", { abortAfterMs: 30 });
        await sleep(5);
        burst = await Promise.all([first, ...Array.from({ length: 3 }, () => g("async", "ms=100", { timeoutSec: 15 }))]);
      } else if (sc === "all-abort") burst = await Promise.all(Array.from({ length: 4 }, () => g("async", "ms=500", { abortAfterMs: 150 })));
      else if (sc === "stuck-holder") {
        // Short timeouts for the test; the stuck call is abandoned by the client after 1 s. Normal calls follow at +0.5 s and +4 s.
        const q = "lt=2000&ht=2000&stale=1000";
        const stuck = g("stuck", q, { abortAfterMs: 1000 });
        await sleep(500);
        const w1 = g("async", `ms=50&${q}`, { timeoutSec: 12 });
        const w2 = g("async", `ms=50&${q}`, { timeoutSec: 12 });
        const rs = await Promise.all([stuck, w1, w2]);
        await sleep(3000);
        rs.push(await g("async", `ms=50&${q}`, { timeoutSec: 12 }));
        burst = rs;
      }
      const wall = Math.round(performance.now() - t0);
      const tail = await probes(c, target, doName);
      const lastOk = tail[tail.length - 1].ok === tail[tail.length - 1].n;
      const firstOk = tail[0].ok === tail[0].n;
      const verdict = tail.every((p) => p.ok === p.n) ? "healthy" : lastOk ? "recovers" : firstOk ? "degrades" : "WEDGED";
      const row = { target, scenario: sc, rep, burst: burst.map((r) => ({ status: r.status, ms: r.ms, err: r.json?.error?.slice(0, 90) ?? r.text?.slice(0, 60), arrived: r.json?.arrived })), wallMs: wall, probes: tail, verdict };
      rows.push(row);
      console.log(`${mode} ${target} ${sc}#${rep}: burst [${row.burst.map((r) => r.status + (r.err && r.status !== 200 ? "(" + r.err.slice(0, 28) + ")" : ""))}] probes ${tail.map((p) => `${p.ok}/${p.n}`).join(" ")} => ${verdict}`);
    }
  }
}
if (dev) stopDev(dev);
if (arg("out")) writeFileSync(arg("out"), JSON.stringify({ when: new Date().toISOString(), mode, local, rows }, null, 1) + "\n");
