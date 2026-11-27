// WT-WF, WT-WF-EVENT and the Workflow cases of WT-ASYNC-NEST (DEC-73) on samples/Onboarding under `cf dev`: steps that return stored results, retries, a sleep, an event
// with a timeout, a non-retryable failure, terminate, and the lock: a sleep longer than the hold timeout holds nothing, two instances and Task.WhenAll of steps share
// the isolate, and plain requests keep flowing while runs are parked.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { ensurePublished, get, lockSummary, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Onboarding");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
before(async () => {
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
}, { timeout: 900000 });
after(() => worker?.stop());

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const post = (/** @type {string} */ path, /** @type {unknown} */ body) => fetch(`${worker.base}${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30000) });
const status = async (/** @type {string} */ id) => (await (await fetch(`${worker.base}/onboard/${id}`, { signal: AbortSignal.timeout(30000) })).json());
let counter = 0;
const create = async (/** @type {Record<string, unknown>} */ input, id = `wf-${Date.now().toString(36)}-${++counter}`) => {
  const r = await post(`/onboard?id=${id}`, { name: "Ada", ...input });
  assert.equal(r.status, 201, await r.text());
  return id;
};
/** Polls the status until the predicate holds. */
async function until(/** @type {string} */ id, /** @type {(s: any) => boolean} */ predicate, ms = 60000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await status(id);
    if (predicate(last)) return last;
    await sleep(150);
  }
  assert.fail(`the instance ${id} did not reach the state in ${ms} ms; last: ${JSON.stringify(last)}`);
}
const waiting = (/** @type {any} */ s) => s.state === "Waiting" || s.state === "Running";
const approve = (/** @type {string} */ id, query = "approved=true&by=ada") => post(`/onboard/${id}/approve?${query}`);

describe("WT-WF", () => {
  test("a run goes through its steps, waits for the approval and completes with the stored results", { timeout: 120000 }, async () => {
    const id = await create({ sleepMs: 200 });
    await sleep(800);
    const mid = await status(id);
    assert.ok(["Running", "Waiting", "Queued"].includes(mid.state), `waiting for the event: ${JSON.stringify(mid)}`);
    assert.equal((await approve(id)).status, 202);
    const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored");
    assert.equal(done.state, "Complete", JSON.stringify(done));
    assert.equal(done.output.instance, id);
    assert.equal(done.output.accountId, `acct-${id}`);
    assert.equal(done.output.approvedBy, "ada");
    assert.deepEqual(done.output.notified, ["welcome:Ada", `provisioned:acct-${id}`]);
    console.log(`WT-WF: complete, the run function ran ${done.output.runs} time(s), the account step's body ${done.output.attempts} time(s)`);
    assert.equal(done.output.attempts, 1, "the account step's body ran once although the run function was executed again: replay returns the stored result");
  });

  test("a failing step is retried as configured and the run continues with the result of the successful attempt", { timeout: 120000 }, async () => {
    const id = await create({ failFirst: 2, sleepMs: 50 });
    await approve(id);
    const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored");
    assert.equal(done.state, "Complete", JSON.stringify(done));
    assert.equal(done.output.attempts, 3, "two failures, then success");
    const log = worker.log();
    assert.match(log, /the account service failed \(attempt 1\)/);
    assert.match(log, /the account service failed \(attempt 2\)/);
  });

  test("a step that fails more often than its retries allow errors the instance with the original message", { timeout: 120000 }, async () => {
    const id = await create({ failFirst: 99, sleepMs: 50 });
    const failed = await until(id, (s) => s.state === "Errored" || s.state === "Complete");
    assert.equal(failed.state, "Errored", JSON.stringify(failed));
    assert.match(failed.errorMessage ?? "", /the account service failed/);
  });

  test("NonRetryableException fails the run at once and its message crosses to the status", { timeout: 120000 }, async () => {
    const id = await create({ sleepMs: 50 });
    await approve(id, "approved=false&by=mallory");
    const failed = await until(id, (s) => s.state === "Errored" || s.state === "Complete");
    assert.equal(failed.state, "Errored", JSON.stringify(failed));
    assert.match(failed.errorMessage ?? "", /rejected by mallory/);
  });

  test("terminate ends an instance that waits", { timeout: 120000 }, async () => {
    const id = await create({ sleepMs: 50 });
    await sleep(600);
    assert.equal((await post(`/onboard/${id}/terminate`)).status, 202);
    const ended = await until(id, (s) => s.state === "Terminated");
    assert.equal(ended.state, "Terminated");
  });
});

describe("WT-WF-EVENT", () => {
  test("an event that does not arrive in time is a timeout error of the run", { timeout: 120000 }, async () => {
    const id = await create({ sleepMs: 50, approvalTimeoutMs: 600 });
    const failed = await until(id, (s) => s.state === "Errored" || s.state === "Complete", 90000);
    assert.equal(failed.state, "Errored", JSON.stringify(failed));
    console.log(`WT-WF-EVENT: timeout error name ${failed.errorName}, message ${JSON.stringify(failed.errorMessage)}`);
  });

  test("an event sent by the client is delivered with its payload", { timeout: 120000 }, async () => {
    const id = await create({ sleepMs: 50 });
    await sleep(500);
    await approve(id, "approved=true&by=grace");
    const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored");
    assert.equal(done.output?.approvedBy, "grace", JSON.stringify(done));
  });
});

describe("WT-ASYNC-NEST: workflows (DEC-73)", () => {
  test("a sleep longer than the hold timeout neither marks the isolate suspect nor blocks other requests (the run holds no lock while it waits)", { timeout: 120000 }, async () => {
    assert.equal((await post("/__cfw/hold-timeout?ms=300")).status, 200);
    try {
      await lockSummary(worker.base, true);
      const id = await create({ sleepMs: 2500 });
      await sleep(600); // the run is in its sleep
      const started = Date.now();
      for (let i = 0; i < 5; i++) {
        const r = await get(`${worker.base}/plain/20`, 10000);
        assert.equal(r.body, "plain 20");
      }
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 2000, `5 plain requests took ${elapsed} ms while a run sleeps: they were queued behind it`);
      const during = await lockSummary(worker.base);
      await approve(id);
      const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
      assert.equal(done.state, "Complete", JSON.stringify(done));
      const summary = await lockSummary(worker.base);
      console.log(`workflow sleep: wfParks ${summary.wfParks}, wfResumes ${summary.wfResumes}, wfReparks ${summary.wfReparks}, holdTimeouts ${summary.holdTimeouts}, lockTimeouts ${summary.lockTimeouts}, state ${summary.state}; ${elapsed} ms for 5 requests during the sleep`);
      assert.equal(summary.state, "ok");
      assert.equal(summary.holdTimeouts, 0);
      assert.equal(summary.lockTimeouts, 0);
      assert.ok(summary.wfParks >= 3, "the run parked on its steps");
      assert.ok(summary.wfResumes >= 1, "and took the lock back before it continued");
      assert.ok(during.queued === 0, "nobody was queued during the sleep");
    } finally {
      await post("/__cfw/hold-timeout?ms=0");
    }
  });

  test("two instances in one isolate interleave without deadlock; Task.WhenAll of steps completes; plain requests flow in between", { timeout: 180000 }, async () => {
    await lockSummary(worker.base, true);
    const ids = await Promise.all(Array.from({ length: 4 }, (_, i) => create({ sleepMs: 200 + i * 150, failFirst: i % 2 })));
    const plain = Promise.all(Array.from({ length: 10 }, async (_, i) => {
      await sleep(i * 120);
      return (await get(`${worker.base}/plain/30`, 20000)).body;
    }));
    await sleep(500);
    for (const id of ids) await approve(id);
    const results = await Promise.all(ids.map((id) => until(id, (s) => s.state === "Complete" || s.state === "Errored", 120000)));
    for (const r of results) {
      assert.equal(r.state, "Complete", JSON.stringify(r));
      assert.equal(r.output.notified.length, 2, "both parallel steps finished");
    }
    assert.deepEqual(await plain, Array.from({ length: 10 }, () => "plain 30"));
    const summary = await lockSummary(worker.base);
    console.log(`4 instances + 10 plain requests: lockTimeouts ${summary.lockTimeouts}, holdTimeouts ${summary.holdTimeouts}, fifoViolations ${summary.fifoViolations}, maxActive ${summary.maxActive}, wfParks ${summary.wfParks}, wfResumes ${summary.wfResumes}, wfReparks ${summary.wfReparks}`);
    assert.equal(summary.lockTimeouts, 0);
    assert.equal(summary.holdTimeouts, 0);
    assert.equal(summary.fifoViolations, 0, "the lock stayed first-in first-out across parks and resumes");
    assert.ok(summary.wfParks >= 12 && summary.wfResumes >= 8, "the runs parked and resumed on their step calls");
    assert.equal(summary.state, "ok");
  });
});
