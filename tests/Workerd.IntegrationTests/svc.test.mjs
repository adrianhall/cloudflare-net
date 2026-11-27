// WT-SVC (US-ENV-08, fetch only) on samples/Services under `cf dev`: a SELF binding (the Worker binds itself: `cf dev` runs the one Worker of the project, so a binding to a
// second local Worker is not available; the deployed shape is the same `bindings.worker({ worker })`). The call goes through the platform's service-binding path and comes back
// into the same isolate, so the lock rules of DEC-73 are exercised: the callee is lent the caller's ticket, nothing deadlocks, nothing is refused.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { capWorkerd, ensurePublished, get, lockSummary, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Services");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker); // hard caps: the cf dev tree is killed by PID when a test or the suite overruns
before(async () => {
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
}, { timeout: 900000 });
after(() => worker?.stop());

const call = (/** @type {string} */ path, /** @type {RequestInit} */ init = {}) => fetch(`${worker.base}${path}`, { ...init, signal: AbortSignal.timeout(30000) });

describe("WT-SVC: service binding (fetch), self binding", () => {
  test("a call by URL reaches the bound Worker and the answer is readable (status, header, body)", { timeout: 60000 }, async () => {
    await lockSummary(worker.base, true);
    const r = await call("/relay/hello/Ada");
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "relayed: Hello, Ada!");
    assert.equal(r.headers.get("x-upstream-status"), "200");
    assert.equal(r.headers.get("x-upstream-served-by"), "services");
  });

  test("method, headers and body are passed on and come back", { timeout: 60000 }, async () => {
    const r = await call("/relay/echo", { method: "POST", body: "hello service" });
    assert.equal(await r.text(), "HELLO SERVICE");
    assert.equal(r.headers.get("x-trace"), "relay-1");
  });

  test("a non-200 answer of the bound Worker is the answer", { timeout: 60000 }, async () => {
    const r = await call("/relay/teapot");
    assert.equal(r.status, 418);
    assert.equal(await r.text(), "short and stout");
  });

  test("the WorkerRequest overload forwards a request and returns the answer as it is", { timeout: 60000 }, async () => {
    const r = await call("/proxy/hello/Grace");
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "Hello, Grace!");
  });

  test("an ASYNC callee in the same isolate is lent the caller's ticket: no lock timeout, nothing refused, a lending counted", { timeout: 60000 }, async () => {
    const before = await lockSummary(worker.base, true);
    assert.equal(before.state, "ok");
    for (let i = 0; i < 5; i++) assert.equal(await (await call(`/relay/async/n${i}`)).text(), `Async hello, n${i}!`);
    const s = await lockSummary(worker.base);
    console.log(`WT-SVC lending: lendings ${s.lendings}, refusedLends ${s.refusedLends}, parks ${s.parks}, lockTimeouts ${s.lockTimeouts}, maxNest ${s.maxNest}`);
    assert.ok(s.lendings >= 5, `each relay is lent the ticket: ${JSON.stringify(s)}`);
    assert.ok(s.parks >= 5, "the call is a park of the caller, like a Durable Object call");
    assert.equal(s.refusedLends, 0);
    assert.equal(s.lockTimeouts, 0);
    assert.equal(s.holdTimeouts, 0);
    assert.equal(s.fifoViolations, 0);
  });

  test("a synchronous callee needs no lending (it runs without the lock)", { timeout: 60000 }, async () => {
    const before = await lockSummary(worker.base, true);
    assert.equal(before.state, "ok");
    assert.equal(await (await call("/relay/hello/Sync")).text(), "relayed: Hello, Sync!");
    const s = await lockSummary(worker.base);
    assert.equal(s.lendings, 0);
    assert.equal(s.lockTimeouts, 0);
  });

  test("negative control (guarded test-hooks build): without lending the async callee fails with lock-reentry instead of deadlocking", { timeout: 60000 }, async () => {
    assert.equal((await fetch(`${worker.base}/__cfw/lending?disable=1`, { method: "POST" })).status, 200);
    assert.equal((await fetch(`${worker.base}/__cfw/lock-timeout?ms=800`, { method: "POST" })).status, 200);
    try {
      const started = Date.now();
      const r = await call("/relay/async/neg");
      const ms = Date.now() - started;
      const body = await r.text();
      console.log(`WT-SVC negative control: HTTP ${r.status} after ${ms} ms: ${body.slice(0, 100)}`);
      assert.equal(r.status, 503, body);
      assert.match(body, /lock-reentry/);
      assert.ok(ms >= 700, "it waited for the lock timeout before giving up");
    } finally {
      await fetch(`${worker.base}/__cfw/lending?disable=0`, { method: "POST" });
      await fetch(`${worker.base}/__cfw/lock-timeout?ms=0`, { method: "POST" });
    }
    assert.equal(await (await call("/relay/async/after")).text(), "Async hello, after!", "the isolate is fine afterwards");
  });

  test("concurrent relays and plain requests all complete, FIFO, no timeout", { timeout: 120000 }, async () => {
    const base = await lockSummary(worker.base, true); // lockTimeouts and holdTimeouts are lifetime counters (the negative control above made one): compare the difference
    const results = await Promise.all(Array.from({ length: 24 }, async (_, i) => {
      if (i % 3 === 0) return (await get(`${worker.base}/plain/30`, 30000)).body;
      return (await (await call(`/relay/async/c${i}`)).text());
    }));
    for (const [i, body] of results.entries()) assert.equal(body, i % 3 === 0 ? "plain 30" : `Async hello, c${i}!`);
    const s = await lockSummary(worker.base);
    console.log(`WT-SVC concurrent: ${JSON.stringify({ lendings: s.lendings, refusedLends: s.refusedLends, lockTimeouts: s.lockTimeouts, holdTimeouts: s.holdTimeouts, fifoViolations: s.fifoViolations, maxQueue: s.maxQueue, maxNest: s.maxNest })}`);
    assert.equal(s.lockTimeouts - base.lockTimeouts, 0);
    assert.equal(s.holdTimeouts - base.holdTimeouts, 0);
    assert.equal(s.fifoViolations, 0);
    assert.equal(s.state, "ok");
  });

  test("a forged lending tag on an inbound request is never lent the lock: it queues behind the holder", { timeout: 120000 }, async () => {
    await lockSummary(worker.base, true);
    const slow = call("/plain/1200"); // holds the lock, not parked on anything
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    const forged = await call("/async/Eve", { headers: { "x-cfw-parent": "forged:token:nonce" } });
    const ms = Date.now() - started;
    assert.equal(await forged.text(), "Async hello, Eve!");
    await slow;
    const s = await lockSummary(worker.base);
    assert.ok(ms >= 600, `the forged request ran after ${ms} ms: it must wait for the holder`);
    assert.ok(s.refusedLends >= 1, `a forged tag is counted as a refused lend: ${JSON.stringify(s)}`);
    assert.equal(s.state, "ok");
  });
});
