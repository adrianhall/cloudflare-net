// Stress of the Orders fulfilment under `cf dev` (not a test: the name does not match node's test patterns; run it by hand):
//   caffeinate -i node tests/Workerd.IntegrationTests/orders.stress.mjs [--iterations 30] [--restart-every 5] [--publish-every 10] [--wait-ms 25000]
// Each iteration places four orders at once: a full flow (ship after the charge), two that time out waiting for the shipment (2 s and 3 s) and a flaky-charge order that times out.
// A miss (an order that does not reach its final status in --wait-ms on the monotonic clock) is a HANG: the script prints the host's lock and park summary, the holder, the status
// of every order, the instance as `cf dev`'s local explorer API sees it (/cdn-cgi/explorer/api/workflows/...) and the log tail, then goes on. A wall-clock jump larger than the
// monotonic one in an iteration means the machine slept; it is reported, and the iteration does not count as a hang. Every wait and every request has a hard timeout; `cf dev` is
// killed by PID on exit and on a cap (the whole run is capped at --max-ms, default 40 min).
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { runCommand } from "../../eng/lib/proc.mjs";
import { deadline, diagnostics, ensurePublished, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const arg = (/** @type {string} */ name, /** @type {number} */ dflt) => (process.argv.includes(`--${name}`) ? Number(process.argv[process.argv.indexOf(`--${name}`) + 1]) : dflt);
const iterations = arg("iterations", 30);
const restartEvery = arg("restart-every", 5);
const publishEvery = arg("publish-every", 10);
const waitMs = arg("wait-ms", 25000);
const maxMs = arg("max-ms", 40 * 60000);
const dir = join(repoRoot, "samples/Orders");
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b";
const devVars = join(dir, ".dev.vars");
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** @type {Awaited<ReturnType<typeof startWorkerd>> | undefined} */
let worker;
const runCap = setTimeout(() => {
  console.error(`stress: run cap ${maxMs} ms reached: stopping`);
  worker?.stop();
  rmSync(devVars, { force: true });
  process.exit(3);
}, maxMs);

async function startFresh(/** @type {boolean} */ publish) {
  worker?.stop();
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  writeFileSync(devVars, "API_TOKEN=stress-throwaway-0123456789abcdef\n", { mode: 0o600 });
  if (publish) process.env.CFW_FORCE_PUBLISH = "1";
  await ensurePublished(dir);
  delete process.env.CFW_FORCE_PUBLISH;
  worker = await startWorkerd(dir);
  const r = await runCommand(join(dir, "node_modules/.bin/cf"), ["d1", "migrations", "apply", LOCAL_D1_ID, "--local", "--dir", "Migrations"], { cwd: dir, timeoutMs: 120000 });
  if (r.code !== 0) throw new Error(`migrations failed:\n${r.output.slice(-1500)}`);
}

const api = (/** @type {string} */ path, /** @type {RequestInit} */ init = {}) => fetch(worker?.base + path, { ...init, signal: AbortSignal.timeout(20000) });
async function place(/** @type {string} */ customer, /** @type {number} */ cents, /** @type {object} */ extra = {}) {
  const r = await api("/orders", { method: "POST", body: JSON.stringify({ customer, amountCents: cents, note: null, ...extra }), headers: { "content-type": "application/json" } });
  if (r.status !== 201) throw new Error(`place ${customer}: HTTP ${r.status} ${await r.text()}`);
  return Number(/\/orders\/(\d+)/.exec(r.headers.get("location") ?? "")?.[1]);
}
async function waitFor(/** @type {number} */ id, /** @type {(s: any) => boolean} */ predicate) {
  const limit = deadline(waitMs);
  let last;
  while (!limit.expired()) {
    const r = await api(`/orders/${id}/status`).catch(() => undefined);
    if (r?.status === 200) {
      last = await r.json();
      if (predicate(last)) return { ok: true, last };
    }
    await sleep(150);
  }
  return { ok: false, last };
}

const stats = { iterations: 0, orders: 0, hangs: 0, slept: 0, restarts: 0 };
try {
  for (let i = 1; i <= iterations; i++) {
    if (i === 1 || (i - 1) % restartEvery === 0) {
      await startFresh(i === 1 || (i - 1) % publishEvery === 0);
      stats.restarts++;
    }
    const wall0 = Date.now();
    const mono0 = performance.now();
    const full = await place("Full", 1250);
    const t2 = await place("Slow2", 100, { shipWithinSeconds: 2 });
    const t3 = await place("Slow3", 100, { shipWithinSeconds: 3 });
    const flaky = await place("Flaky Ltd", 100, { shipWithinSeconds: 2 });
    const charged = await waitFor(full, (s) => s.status === "charged" && s.workflowState === "Running");
    if (charged.ok) await api(`/orders/${full}/ship?carrier=dhl`, { method: "POST" });
    const results = await Promise.all([
      waitFor(full, (s) => s.status === "completed" && s.workflowState === "Complete"),
      waitFor(t2, (s) => s.status === "shipping-timeout" && s.workflowState === "Complete"),
      waitFor(t3, (s) => s.status === "shipping-timeout" && s.workflowState === "Complete"),
      waitFor(flaky, (s) => s.status === "shipping-timeout" && s.workflowState === "Complete"),
    ]);
    stats.iterations++;
    stats.orders += 4;
    const ids = [full, t2, t3, flaky];
    const missed = results.map((r, k) => ({ ...r, id: ids[k] })).filter((r) => !r.ok);
    const drift = Math.round(Date.now() - wall0 - (performance.now() - mono0));
    if (!charged.ok || missed.length) {
      if (drift > 5000) {
        stats.slept++;
        console.log(`iteration ${i}: the machine slept (${drift} ms of wall clock the monotonic clock did not see); not counted as a hang`);
        continue;
      }
      stats.hangs++;
      console.log(`=== HANG in iteration ${i}: ${!charged.ok ? "the full flow never reached charged/Running" : `orders ${missed.map((m) => m.id).join(", ")} did not reach their final status in ${waitMs} ms`}`);
      console.log(await diagnostics(/** @type {any} */ (worker), ids.map((id) => `/orders/${id}/status`)));
      for (const id of ids) {
        const raw = await api(`/cdn-cgi/explorer/api/workflows/orders-worker-order-workflow/instances/order-${id}`).then(async (r) => `${r.status} ${(await r.text()).slice(0, 700)}`).catch((e) => String(e));
        console.log(`explorer instance order-${id}: ${raw}`);
      }
    } else if (i % 5 === 0) console.log(`iteration ${i}/${iterations}: ok (${Math.round(performance.now() - mono0)} ms)`);
  }
} finally {
  clearTimeout(runCap);
  const summary = worker ? await fetch(`${worker.base}/__cfw/lock-summary`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => undefined) : undefined;
  if (summary) console.log(`final lock summary (last worker): ${JSON.stringify({ state: summary.state, wfParks: summary.wfParks, wfResumes: summary.wfResumes, wfKept: summary.wfKept, wfAborted: summary.wfAborted, parkedWithMono: summary.parkedWithMono, parkedWithImports: summary.parkedWithImports, armedWhileReleased: summary.armedWhileReleased, refusedParks: summary.refusedParks, refusedLends: summary.refusedLends, lockTimeouts: summary.lockTimeouts, holdTimeouts: summary.holdTimeouts, fifoViolations: summary.fifoViolations })}`);
  worker?.stop();
  rmSync(devVars, { force: true });
  console.log(`stress result: ${JSON.stringify(stats)}`);
}
process.exitCode = stats.hangs > 0 ? 1 : 0;
