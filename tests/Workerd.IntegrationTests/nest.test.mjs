// WT-ASYNC-NEST (DEC-73): nested managed calls in one isolate. Under `cf dev` the Worker and its Durable Objects share the isolate, so a Worker → DO RPC
// that awaits a fetch needs the lock holder's ticket lent to the callee (otherwise the callee queues behind its own caller). Runs on samples/Counter.
//   nested call, bursts K = 4 / 8 / 16 with plain async requests interleaved, DO → DO chain, Task.WhenAll of outbound calls (from the Worker and from a DO),
//   parked time excluded from the hold timer, and (guarded test-hooks build) the negative control: lending off → 503 X-CFW-Reason: lock-reentry.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { ensurePublished, get, lockSummary, repoRoot, startUpstream, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Counter");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
/** @type {Awaited<ReturnType<typeof startUpstream>>} */
let upstream;

before(async () => {
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  upstream = await startUpstream();
  worker = await startWorkerd(dir);
}, { timeout: 900000 });

after(async () => {
  worker?.stop();
  await upstream?.close();
});

const up = (/** @type {number} */ ms = 20) => encodeURIComponent(`${upstream.url}/x?ms=${ms}`);
const post = (/** @type {string} */ path) => fetch(`${worker.base}${path}`, { method: "POST", signal: AbortSignal.timeout(15000) });
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

describe("WT-ASYNC-NEST", () => {
  test("a Worker → Durable Object RPC that awaits a fetch completes: the ticket is lent to the callee", { timeout: 60000 }, async () => {
    await lockSummary(worker.base, true);
    const r = await get(`${worker.base}/nest/first?url=${up()}`);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.body, "up");
    const summary = await lockSummary(worker.base);
    console.log(`nested call: lendings ${summary.lendings}, maxNest ${summary.maxNest}, maxActive ${summary.maxActive}, lockTimeouts ${summary.lockTimeouts}`);
    assert.ok(summary.lendings >= 1, `no lending happened: the Durable Object does not share the isolate here? ${JSON.stringify(summary)}`);
    assert.ok(summary.maxNest >= 2);
    assert.equal(summary.lockTimeouts, 0);
  });

  for (const k of [4, 8, 16]) {
    test(`K = ${k} concurrent nested calls with plain async requests interleaved`, { timeout: 120000 }, async () => {
      await lockSummary(worker.base, true);
      let failures = 0;
      for (let burst = 0; burst < 5; burst++) {
        const nested = Array.from({ length: k }, (_, i) => get(`${worker.base}/nest/b${k}-${burst}-${i}?url=${up()}`, 30000).catch((e) => ({ status: 0, body: String(e), headers: new Headers() })));
        const plain = Array.from({ length: k }, (_, i) => get(`${worker.base}/plain/${10 + i}`, 30000).catch((e) => ({ status: 0, body: String(e), headers: new Headers() })));
        const replies = await Promise.all([...nested, ...plain]);
        replies.slice(0, k).forEach((r) => (r.status !== 200 || r.body !== "up" ? failures++ : 0));
        replies.slice(k).forEach((r, i) => (r.status !== 200 || r.body !== `plain ${10 + i}` ? failures++ : 0));
      }
      const summary = await lockSummary(worker.base);
      console.log(`K=${k}: ${failures} failure(s) in ${5 * 2 * k} requests; lendings ${summary.lendings}, maxNest ${summary.maxNest}, maxQueue ${summary.maxQueue}, fifoViolations ${summary.fifoViolations}, lockTimeouts ${summary.lockTimeouts}, holdTimeouts ${summary.holdTimeouts}`);
      assert.equal(failures, 0);
      assert.equal(summary.fifoViolations, 0);
      assert.equal(summary.lockTimeouts, 0);
      assert.equal(summary.holdTimeouts, 0);
      assert.ok(summary.lendings >= 5 * k);
      assert.equal(summary.state, "ok");
    });
  }

  test("a Durable Object → Durable Object chain (depth 3) ends in a fetch, in bursts", { timeout: 120000 }, async () => {
    await lockSummary(worker.base, true);
    const single = await get(`${worker.base}/chain/solo?depth=3&url=${up()}`);
    assert.equal(single.body, "3>2>1>up");
    const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => get(`${worker.base}/chain/c${i}?depth=3&url=${up()}`, 30000)));
    assert.deepEqual(replies.map((r) => [r.status, r.body]), Array.from({ length: 6 }, () => [200, "3>2>1>up"]));
    const summary = await lockSummary(worker.base);
    console.log(`chain: lendings ${summary.lendings}, maxNest ${summary.maxNest}, lockTimeouts ${summary.lockTimeouts}`);
    assert.ok(summary.maxNest >= 4, `a depth-3 chain nests Worker + 3 objects: ${summary.maxNest}`);
    assert.equal(summary.lockTimeouts, 0);
  });

  test("Task.WhenAll of outbound calls: from the Worker, and from a Durable Object (nested)", { timeout: 120000 }, async () => {
    const fromWorker = await get(`${worker.base}/whenall?n=4&url=${up()}`);
    assert.equal(fromWorker.body, "up,up,up,up");
    const fromObject = await get(`${worker.base}/nested-whenall/nw?n=4&url=${up()}`);
    assert.equal(fromObject.body, "up,up,up,up");
    const burst = await Promise.all(Array.from({ length: 4 }, (_, i) => get(`${worker.base}/nested-whenall/nb${i}?n=3&url=${up()}`, 30000)));
    assert.deepEqual(burst.map((r) => [r.status, r.body]), Array.from({ length: 4 }, () => [200, "up,up,up"]));
    const summary = await lockSummary(worker.base);
    assert.equal(summary.lockTimeouts, 0);
    assert.equal(summary.state, "ok");
  });

  test("a long nested call blocks other requests only for its duration: a plain request that arrives meanwhile queues behind the tree and then succeeds", { timeout: 60000 }, async () => {
    // The parked-time accounting itself (DEC-73: parked time of a tree does not count toward the hold timeout) is unit-tested in park.test.mjs: under `cf dev` the
    // callee of a nested call runs managed code in this isolate, so its time is active time and never parked.
    await lockSummary(worker.base, true);
    const slow = get(`${worker.base}/nest/parked?url=${up(1200)}`, 30000);
    await sleep(250);
    const started = Date.now();
    const other = await get(`${worker.base}/plain/5`, 30000);
    const waited = Date.now() - started;
    const parked = await slow;
    assert.equal(parked.status, 200, parked.body);
    assert.equal(other.status, 200, other.body);
    assert.ok(waited >= 700, `the plain request waited ${waited} ms for the tree`);
    const summary = await lockSummary(worker.base);
    assert.equal(summary.holdTimeouts, 0, JSON.stringify(summary));
    assert.equal(summary.state, "ok");
  });

  test("an error in the callee crosses back as a DurableObjectException with its message, and the lock is free afterwards", { timeout: 60000 }, async () => {
    const r = await get(`${worker.base}/fail/failing`);
    assert.equal(r.status, 502);
    assert.match(r.body, /boom from the object/);
    assert.equal((await get(`${worker.base}/plain/5`)).status, 200);
    assert.equal((await lockSummary(worker.base)).state, "ok");
  });

  test("negative control (guarded test-hooks build): without lending the nested call fails with 503 X-CFW-Reason: lock-reentry instead of deadlocking", { timeout: 60000 }, async () => {
    assert.equal((await post("/__cfw/lending?disable=1")).status, 200);
    assert.equal((await post("/__cfw/lock-timeout?ms=800")).status, 200);
    try {
      const started = Date.now();
      const r = await get(`${worker.base}/try-nest/neg?url=${up()}`, 30000);
      const elapsed = Date.now() - started;
      console.log(`negative control: HTTP ${r.status}, reason ${r.headers.get("x-cfw-reason")}, after ${elapsed} ms: ${r.body.slice(0, 120)}`);
      assert.equal(r.status, 503, r.body);
      assert.equal(r.headers.get("x-cfw-reason"), "lock-reentry");
      assert.match(r.body, /^CFW:lock-reentry:/);
      assert.ok(elapsed >= 700, "it waited for the lock timeout before giving up");
    } finally {
      await post("/__cfw/lending?disable=0");
      await post("/__cfw/lock-timeout?ms=0");
    }

    const after = await get(`${worker.base}/nest/after?url=${up()}`);
    assert.equal(after.body, "up", "with lending back on the same call works");
  });
});
