// WT-WF, WT-WF-EVENT and the Workflow cases of WT-ASYNC-NEST (DEC-73) on samples/Onboarding under `cf dev`: steps that return stored results, retries, a sleep, an event
// with a timeout, a non-retryable failure, terminate, and the lock: a sleep longer than the hold timeout holds nothing, two instances and Task.WhenAll of steps share
// the isolate, and plain requests keep flowing while runs are parked.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { capWorkerd, ensurePublished, get, lockSummary, repoRoot, startUpstream, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Onboarding");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker, { perTestMs: 180000 }); // hard caps: the cf dev tree is killed by PID when a test or the suite overruns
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
      assert.equal((await (await get(`${worker.base}/__cfw/holder`, 5000)).body).includes('"id":null'), true, "a quiescent run holds no lock while it sleeps");
      await approve(id);
      const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
      assert.equal(done.state, "Complete", JSON.stringify(done));
      const summary = await lockSummary(worker.base);
      console.log(`workflow sleep: wfParks ${summary.wfParks}, wfResumes ${summary.wfResumes}, wfReparks ${summary.wfReparks}, holdTimeouts ${summary.holdTimeouts}, lockTimeouts ${summary.lockTimeouts}, state ${summary.state}; ${elapsed} ms for 5 requests during the sleep`);
      assert.equal(summary.state, "ok");
      assert.equal(summary.parkedWithMono, 0, "a run released the lock while the isolate had Mono work pending");
      assert.equal(summary.parkedWithImports, 0, "a run released the lock with a host import outstanding");
      assert.equal(summary.armedWhileReleased, 0, "managed work was armed while a run was released and nobody held the lock");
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
    assert.equal(summary.parkedWithMono, 0, "a run released the lock while the isolate had Mono work pending");
    assert.equal(summary.parkedWithImports, 0, "a run released the lock with a host import outstanding");
    assert.equal(summary.armedWhileReleased, 0, "managed work was armed while a run was released and nobody held the lock");
    assert.ok(summary.wfParks >= 12 && summary.wfResumes >= 8, "the runs parked and resumed on their step calls");
    assert.equal(summary.state, "ok");
  });
});

describe("WT-WF: release only when quiescent, resume without a timeout, never resume in an unusable runtime (DEC-73)", () => {
  test("a run with a pending Task.Delay keeps the lock while it is parked (and the counters show a kept lock, not a release)", { timeout: 120000 }, async () => {
    await lockSummary(worker.base, true);
    const id = await create({ sleepMs: 1500, timerMs: 2500 });
    await sleep(700); // past create-account: the run is in its sleep with the timer pending
    const holder = JSON.parse((await get(`${worker.base}/__cfw/holder`, 5000)).body);
    assert.notEqual(holder.id, null, "the lock was released although a managed timer was pending");
    const during = await lockSummary(worker.base);
    assert.ok(during.wfKept >= 1 && during.keptWithMono >= 1, `kept lock: ${JSON.stringify(during)}`);
    assert.equal(during.parkedWithMono, 0);
    await approve(id);
    const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
    assert.equal(done.state, "Complete", JSON.stringify(done));
    const after = await lockSummary(worker.base);
    assert.equal(after.parkedWithMono, 0);
    assert.equal(after.parkedWithImports, 0);
    assert.equal(after.state, "ok");
    console.log(`kept lock: wfKept ${after.wfKept}, keptWithMono ${after.keptWithMono}, keptWithImports ${after.keptWithImports}, parkedWithMono ${after.parkedWithMono}`);
  });

  test("a parked run takes the lock back without a timeout: it waits behind a long request longer than the lock timeout and still resumes", { timeout: 120000 }, async () => {
    assert.equal((await post("/__cfw/lock-timeout?ms=300")).status, 200);
    try {
      await lockSummary(worker.base, true);
      const id = await create({ sleepMs: 1200 });
      await sleep(800);
      const slow = get(`${worker.base}/plain/1800`, 20000); // holds the lock when the sleep ends (about 1300 ms after the start)
      await sleep(1900); // the slow request has finished and the run has taken the lock back (waiting for it)
      await slow;
      await sleep(500);
      await approve(id);
      const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
      assert.equal(done.state, "Complete", JSON.stringify(done));
      assert.equal((await slow).body, "plain 1800");
      const summary = await lockSummary(worker.base);
      console.log(`resume without timeout: maxResumeWaitMs ${summary.maxResumeWaitMs}, lockTimeouts ${summary.lockTimeouts}, wfAborted ${summary.wfAborted}`);
      assert.equal(summary.lockTimeouts, 0, "the resume timed out");
      assert.equal(summary.wfAborted, 0);
      assert.ok(summary.maxResumeWaitMs > 300, `the resume did not wait for the lock (${summary.maxResumeWaitMs} ms)`);
    } finally {
      await post("/__cfw/lock-timeout?ms=0");
    }
  });

  test("a run parked when the runtime becomes suspect is never resumed: its platform-facing run() is rejected (retryable) and no managed code runs after it", { timeout: 120000 }, async () => {
    await lockSummary(worker.base, true);
    const id = await create({ sleepMs: 2000 });
    await sleep(900);
    assert.equal((await post("/__cfw/suspect?set=1")).status, 200);
    try {
      const deadline = Date.now() + 30000;
      while ((await lockSummary(worker.base)).wfAborted < 1 && Date.now() < deadline) await sleep(200);
    } finally {
      await post("/__cfw/suspect?set=0");
    }
    const failed = await until(id, (s) => s.state === "Errored" || s.state === "Complete", 30000);
    const summary = await lockSummary(worker.base);
    assert.equal(failed.state, "Errored", JSON.stringify(failed));
    assert.match(failed.errorMessage ?? "", /workflow-run-aborted/);
    assert.ok(summary.wfAborted >= 1, JSON.stringify(summary));
    // Nothing of the run continued once the runtime was healthy again: no step after the sleep ran, and the instance stays errored.
    await approve(id).catch(() => undefined);
    await sleep(1500);
    assert.equal((await status(id)).state, "Errored");
    assert.doesNotMatch(worker.log(), new RegExp(`welcome:Ada[^\\n]*${id}`));
    console.log(`abort on suspect: wfAborted ${summary.wfAborted}; \`cf dev\` fails the instance (it does not replay it): ${failed.errorMessage}`);
  });
});

describe("WT-WF: work armed in the same synchronous stretch as a step call (the quiescence check runs after the managed code has yielded)", () => {
  /** @type {Awaited<ReturnType<typeof startUpstream>>} */
  let upstream;
  before(async () => {
    upstream = await startUpstream();
  });
  after(() => upstream?.close());

  const cases = [
    { name: "a Task.Delay awaited right after the step call", overlap: "delay", kind: "keptWithMono" },
    { name: "Task.WhenAll(step.DoAsync, Task.Delay)", overlap: "whenall-delay", kind: "keptWithMono" },
    { name: "a fetch awaited right after the step call", overlap: "fetch", kind: "keptWithImports" },
    { name: "Task.WhenAll(step.DoAsync, FetchAsync)", overlap: "whenall-fetch", kind: "keptWithImports" },
  ];
  for (const c of cases) {
    test(`${c.name}: the run keeps the lock while the other work is in flight, and nothing is armed while it is released`, { timeout: 120000 }, async () => {
      await lockSummary(worker.base, true);
      const id = await create({ sleepMs: 50, overlap: c.overlap, timerMs: 700, upstream: `${upstream.url}/x?ms=700` });
      await approve(id);
      const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
      assert.equal(done.state, "Complete", JSON.stringify(done));
      const summary = await lockSummary(worker.base);
      console.log(`${c.overlap}: wfKept ${summary.wfKept}, ${c.kind} ${summary[c.kind]}, armedWhileReleased ${summary.armedWhileReleased}, parkedWithMono ${summary.parkedWithMono}, parkedWithImports ${summary.parkedWithImports}`);
      assert.ok(summary.wfKept >= 1 && summary[c.kind] >= 1, `the run released the lock with the other work in flight: ${JSON.stringify(summary)}`);
      assert.equal(summary.armedWhileReleased, 0);
      assert.equal(summary.parkedWithMono, 0);
      assert.equal(summary.parkedWithImports, 0);
      assert.equal(summary.state, "ok");
    });
  }

  test("a short timer armed in the same stretch drains before the release: the release is deferred, never overlapped", { timeout: 120000 }, async () => {
    await lockSummary(worker.base, true);
    const id = await create({ sleepMs: 50, overlap: "delay", timerMs: 20 });
    await approve(id);
    const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
    assert.equal(done.state, "Complete", JSON.stringify(done));
    const summary = await lockSummary(worker.base);
    assert.equal(summary.armedWhileReleased, 0);
    assert.equal(summary.parkedWithMono, 0);
  });
});

describe("WT-WF: the suspended-step path and reparkWhenIdle (DEC-73 hardening)", () => {
  test("a step callback in flight while other requests run: nothing of the released run executes, armedWhileReleased stays 0 and the lock stays FIFO", { timeout: 120000 }, async () => {
    await lockSummary(worker.base, true);
    const id = await create({ sleepMs: 50, overlap: "delay", timerMs: 300 }); // the step body takes ~1.1 s: its callback is in flight while the plain requests run
    await sleep(150);
    const plain = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      await sleep(i * 100);
      return (await get(`${worker.base}/plain/20`, 30000)).body;
    }));
    assert.deepEqual(plain, Array.from({ length: 6 }, () => "plain 20"));
    await approve(id);
    const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
    assert.equal(done.state, "Complete", JSON.stringify(done));
    const summary = await lockSummary(worker.base);
    assert.equal(summary.armedWhileReleased, 0, JSON.stringify(summary));
    assert.equal(summary.fifoViolations, 0);
    assert.equal(summary.parkedWithMono, 0);
    assert.equal(summary.parkedWithImports, 0);
  });

  test("reparkWhenIdle: the step resumes the run while a platform sleep is still outstanding, the run lets the lock go again (wfReparks), other requests flow, and nothing is armed while it is released", { timeout: 120000 }, async () => {
    await lockSummary(worker.base, true);
    const id = await create({ sleepMs: 50, overlap: "whenall-sleep" });
    const started = Date.now();
    await sleep(500); // the step is done, the 1.5 s sleep is not
    const t0 = Date.now();
    const plain = await get(`${worker.base}/plain/20`, 10000);
    const plainMs = Date.now() - t0;
    assert.equal(plain.body, "plain 20");
    assert.ok(plainMs < 800, `a plain request took ${plainMs} ms while the run waits for its sleep: the lock was not released again`);
    const during = await lockSummary(worker.base);
    assert.equal((JSON.parse((await get(`${worker.base}/__cfw/holder`, 5000)).body)).id, null, "nobody holds the lock while the run waits for the sleep");
    await approve(id);
    const done = await until(id, (s) => s.state === "Complete" || s.state === "Errored", 90000);
    assert.equal(done.state, "Complete", JSON.stringify(done));
    const summary = await lockSummary(worker.base);
    console.log(`repark: wfReparks ${summary.wfReparks}, wfResumes ${summary.wfResumes}, wfKept ${summary.wfKept}, armedWhileReleased ${summary.armedWhileReleased}, fifoViolations ${summary.fifoViolations}, run took ${Date.now() - started} ms (during: reparks ${during.wfReparks})`);
    assert.ok(summary.wfReparks >= 1, `the run was never released again after a resume: ${JSON.stringify(summary)}`);
    assert.equal(summary.armedWhileReleased, 0);
    assert.equal(summary.fifoViolations, 0);
    assert.equal(summary.parkedWithMono, 0);
    assert.equal(summary.parkedWithImports, 0);
    assert.equal(summary.state, "ok");
  });
});
