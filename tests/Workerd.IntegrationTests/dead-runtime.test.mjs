// WT-DEAD-RUNTIME (US-RT-06, DEC-68, TR-20) under `cf dev`. A .NET runtime that exits stays dead for its isolate; the host detects it, answers the failing request with a structured
// 500 `runtime-dead`, fails later requests fast and forces an isolate recycle (a deliberate JS-memory allocation after the response). The test-hooks build fails the next managed call of a
// chosen entry kind with the text of a fatal exit (`Program terminated with exit(1)`), so the fatal GC abort of S8 need not be reproduced. Local limits: under `cf dev` the Worker and the
// Durable Objects share ONE isolate and workerd does not enforce the 128 MiB limit, so the recycle cannot replace the isolate here (it is observed through the summary, with a small
// allocation); the platform's replacement, `ctx.abort()` not recovering a Durable Object, and the Workflow entry are not observable locally (DEC-68: Workflow is untested).
// Also: the `runtime-suspect` state answers 503 with Retry-After and is left by clearing it, and a failed runtime START is retried by the next request, which clears `startError`.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { capWorkerd, ensurePublished, get, lockSummary, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const hello = join(repoRoot, "samples/HelloWorker");
const counter = join(repoRoot, "samples/Counter");
/** @type {Awaited<ReturnType<typeof startWorkerd>> | undefined} */
let worker;
capWorkerd(() => worker);
after(() => worker?.stop());

const post = (/** @type {string} */ path) => fetch(`${worker?.base}${path}`, { method: "POST", signal: AbortSignal.timeout(15000) });
const call = async (/** @type {string} */ path) => {
  const r = await fetch(`${worker?.base}${path}`, { signal: AbortSignal.timeout(60000) });
  return { status: r.status, headers: r.headers, body: await r.text() };
};
/** @param {string} dir */
async function fresh(dir) {
  worker?.stop();
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
  await post("/__cfw/recycle-size?chunks=1"); // the recycle allocates 16 MiB, not 640
}

describe("WT-DEAD-RUNTIME: Worker fetch", () => {
  test("a fatal runtime exit: the failing request gets the structured 500, later requests fail fast, the isolate recycle is forced", { timeout: 180000 }, async () => {
    await fresh(hello);
    assert.equal((await call("/hello/Ada")).status, 200);
    assert.equal((await lockSummary(worker.base)).state, "ok");
    assert.equal((await post("/__cfw/poison?entry=worker")).status, 200);
    const failing = await call("/hello/Ada");
    assert.equal(failing.status, 500);
    assert.equal(failing.headers.get("x-cfw-reason"), "runtime-dead");
    assert.match(String(failing.headers.get("content-type")), /^application\/problem\+json/);
    const body = JSON.parse(failing.body);
    assert.equal(body.status, 500);
    assert.equal(body.cfwReason, "runtime-dead");
    assert.ok(!/Program terminated|injected/.test(failing.body), "no runtime text leaks into the answer");
    await new Promise((r) => setTimeout(r, 500)); // the recycle runs in waitUntil after the response
    const summary = await lockSummary(worker.base);
    assert.equal(summary.state, "dead");
    assert.equal(summary.dead, true);
    assert.equal(summary.recycled, true, "the isolate recycle was forced (DEC-68)");
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const later = await call("/hello/Ada");
      assert.equal(later.status, 500, "a dead runtime fails fast for the rest of the isolate's life");
      assert.equal(later.headers.get("x-cfw-reason"), "runtime-dead");
      assert.ok(Date.now() - t0 < 2000, "the later requests do not touch the runtime");
    }
  });
});

describe("WT-DEAD-RUNTIME: Durable Object", () => {
  test("a fatal exit inside a Durable Object call: the call fails with the structured error, the object's runtime is dead and recycled", { timeout: 180000 }, async () => {
    await fresh(counter);
    const ok = await fetch(`${worker?.base}/counter/dead1/increment`, { method: "POST", signal: AbortSignal.timeout(60000) });
    assert.equal(await ok.text(), "1", "the object works before the poison");
    assert.equal((await post("/__cfw/poison?entry=do")).status, 200);
    const failing = await fetch(`${worker?.base}/counter/dead1/increment`, { method: "POST", signal: AbortSignal.timeout(60000) });
    console.log(`WT-DEAD-RUNTIME DO: the failing call answered HTTP ${failing.status} x-cfw-reason ${failing.headers.get("x-cfw-reason")} ${(await failing.text()).slice(0, 160)}`);
    assert.ok(failing.status >= 500, "the call that hit the dead runtime fails");
    await new Promise((r) => setTimeout(r, 500));
    const summary = await lockSummary(worker.base);
    assert.equal(summary.dead, true);
    assert.equal(summary.recycled, true);
    const later = await fetch(`${worker?.base}/counter/dead1/increment`, { method: "POST", signal: AbortSignal.timeout(60000) });
    assert.ok(later.status >= 500, "the object stays failing while its isolate (and runtime) is dead");
  });
});

describe("WT-DEAD-RUNTIME: Workflow (DEC-68, the case that was untested)", () => {
  const onboarding = join(repoRoot, "samples/Onboarding");
  const wfPost = async (/** @type {string} */ path, /** @type {unknown} */ body) => {
    const r = await fetch(`${worker?.base}${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30000) });
    return { status: r.status, reason: r.headers.get("x-cfw-reason"), text: await r.text() };
  };
  const wfStatus = async (/** @type {string} */ id) => (await fetch(`${worker?.base}/onboard/${id}`, { signal: AbortSignal.timeout(30000) }).then((r) => r.json()).catch(() => ({ state: "unreachable" })));

  test("the runtime dies while a run waits: the step callback fails as a dead runtime and its retries are bounded and fail fast; as built, no recycle is forced from a callback; a fresh runtime is not observable under cf dev", { timeout: 240000 }, async () => {
    await fresh(onboarding);
    const id = `dead-${Date.now().toString(36)}`;
    // A bounded instance: the account step has retries (limit 4, 50 ms) and the run waits for the approval event (60 s timeout) after a short sleep.
    assert.equal((await wfPost(`/onboard?id=${id}`, { name: "Ada", sleepMs: 100, approvalTimeoutMs: 30000 })).status, 201);
    const waitDeadline = Date.now() + 60000;
    for (;;) {
      const s = await wfStatus(id);
      if (s.state === "Waiting" || s.state === "Running") {
        if (s.state === "Waiting" || Date.now() > waitDeadline - 55000) break;
      }
      assert.ok(Date.now() < waitDeadline, `the instance never waited: ${JSON.stringify(s)}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 800)); // the account step is done and the run is parked on the approval event
    assert.equal((await post("/__cfw/poison?entry=step")).status, 200); // the next managed call of a Workflow step body dies like a fatal exit (the approval request itself is untouched)
    assert.equal((await wfPost(`/onboard/${id}/approve?approved=true&by=ada`)).status >= 200, true);
    // As built: the step callback's run() throws runtime-dead (500); the platform sees a failing step body, retries it, and every retry meets the dead runtime (the isolate cannot be replaced
    // under cf dev). The Worker is dead too, so the instance cannot be asked through the Worker: its fate is read from the cf dev log, within a bounded wait.
    const deadline = Date.now() + 90000;
    const failures = () => (worker.log().match(/CFW:runtime-dead: the \.NET runtime of this isolate has exited/g) ?? []).length;
    while (Date.now() < deadline && failures() < 4) await new Promise((r) => setTimeout(r, 500));
    const afterFirst = failures();
    await new Promise((r) => setTimeout(r, 15000)); // the retries are bounded: the count settles
    const settled = failures();
    await new Promise((r) => setTimeout(r, 5000));
    console.log(`WT-DEAD-RUNTIME workflow: the step body failed with CFW:runtime-dead ${afterFirst} -> ${settled} time(s) in the log (each attempt is logged twice), settled ${failures() === settled}`);
    assert.ok(settled >= 4, "the platform retried the failing step body (every attempt is logged twice), and every attempt met the dead runtime");
    assert.equal(failures(), settled, "the retries are bounded: no new failure after the wait");
    assert.ok(!/welcome:Ada|provisioned:acct/.test(worker.log()), "no step completed after the runtime died");
    const summary = await lockSummary(worker.base);
    assert.equal(summary.dead, true);
    // AS BUILT (a finding): the recycle is forced with the ExecutionContext of the failing request (ctx.waitUntil); a step body callback has none, so a runtime that dies inside a Workflow
    // step is detected and every retry fails fast, but the isolate recycle is NOT forced from there; the next Worker request or run that fails would force it. Recorded, not asserted as intended.
    console.log(`WT-DEAD-RUNTIME workflow: recycled after a dead runtime in a step callback: ${summary.recycled}`);
    assert.equal(summary.recycled, false, "as built: a dead runtime inside a step callback does not force the recycle by itself (no ExecutionContext to waitUntil); IMP-80 records it");
    // The dead runtime serves nothing, and fails fast, the same for the Worker entry of this isolate (a new instance cannot even be created).
    const t0 = Date.now();
    const later = await wfPost(`/onboard?id=${id}-again`, { name: "Bo" });
    assert.equal(later.status, 500);
    assert.equal(later.reason, "runtime-dead");
    assert.ok(Date.now() - t0 < 3000);
  });
});

describe("WT-DEAD-RUNTIME: runtime-suspect and the failed start", () => {
  test("runtime-suspect answers 503 with Retry-After and recovers when it is cleared", { timeout: 180000 }, async () => {
    await fresh(hello);
    assert.equal((await call("/hello/Ada")).status, 200);
    await post("/__cfw/suspect?set=1");
    const r = await call("/hello/Ada");
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("x-cfw-reason"), "runtime-suspect");
    assert.equal(r.headers.get("retry-after"), "1");
    assert.match(String(r.headers.get("content-type")), /^application\/problem\+json/);
    assert.equal((await lockSummary(worker.base)).state, "suspect");
    await post("/__cfw/suspect?set=0");
    const back = await call("/hello/Ada");
    assert.equal(back.status, 200, "the next request after the mark is cleared is served");
    assert.equal((await lockSummary(worker.base)).state, "ok");
  });

  test("a failed runtime start leaves startError (state dead); the next request retries, succeeds and clears it", { timeout: 180000 }, async () => {
    await fresh(hello); // no request yet: the runtime has not been started
    let s = await lockSummary(worker.base);
    assert.equal(s.started, false);
    assert.equal((await post("/__cfw/fail-start?n=1")).status, 200);
    const failed = await call("/hello/Ada");
    console.log(`WT-DEAD-RUNTIME failed start: HTTP ${failed.status} x-cfw-reason ${failed.headers.get("x-cfw-reason")} ${failed.body.slice(0, 120)}`);
    assert.ok(failed.status >= 500, "the request that hit the failed start fails");
    assert.ok(!/injected/.test(failed.body), "no start-failure text leaks into the answer");
    s = await lockSummary(worker.base);
    assert.equal(s.started, false);
    assert.match(String(s.startError), /injected runtime start failure/);
    assert.equal(s.state, "dead", "a recorded start error reads as dead until a retry succeeds");
    const retry = await call("/hello/Ada");
    assert.equal(retry.status, 200);
    assert.equal(retry.body, "Hello, Ada!");
    s = await lockSummary(worker.base);
    assert.equal(s.startError, null, "a successful retry clears startError");
    assert.equal(s.started, true);
    assert.equal(s.state, "ok");
  });
});
