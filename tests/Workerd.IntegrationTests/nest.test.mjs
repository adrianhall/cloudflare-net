// WT-ASYNC-NEST (DEC-73): nested managed calls in one isolate. Under `cf dev` the Worker and its Durable Objects share the isolate, so a Worker → DO RPC
// that awaits a fetch needs the lock holder's ticket lent to the callee (otherwise the callee queues behind its own caller). Runs on samples/Counter.
//   nested call, bursts K = 4 / 8 / 16 with plain async requests interleaved, DO → DO chain, Task.WhenAll of outbound calls (from the Worker and from a DO),
//   parked time excluded from the hold timer, and (guarded test-hooks build) the negative control: lending off → 503 X-CFW-Reason: lock-reentry.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { capWorkerd, ensurePublished, get, lockSummary, repoRoot, startUpstream, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Counter");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker); // hard caps: the cf dev tree is killed by PID when a test or the suite overruns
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

  test("the host's internal x-cfw-parent header never reaches managed code, whatever a client sends", { timeout: 60000 }, async () => {
    const forged = { "x-cfw-parent": "f1:f1:00000000000000000000000000000000" };
    const seen = await fetch(`${worker.base}/headers-seen`, { headers: forged, signal: AbortSignal.timeout(15000) });
    assert.equal(await seen.text(), "none", "stripped at the Worker's fetch entry");
    const inObject = await fetch(`${worker.base}/counter/par/parent`, { headers: forged, signal: AbortSignal.timeout(15000) });
    assert.equal(await inObject.text(), "none", "the object's fetch never sees it either");
  });

  test("a client-supplied x-cfw-parent is not lent anything: a request that names the parked holder queues like any other", { timeout: 60000 }, async () => {
    await get(`${worker.base}/counter/forge`); // activate the object first: its initialisation is a lent call of its own
    await lockSummary(worker.base, true);
    const long = get(`${worker.base}/nest/forge?url=${up(900)}`, 30000);
    await sleep(250); // the first request is now parked on its outbound call and holds the lock
    const started = Date.now();
    const guess = await fetch(`${worker.base}/plain/5`, { headers: { "x-cfw-parent": "f1:f1:ffffffffffffffffffffffffffffffff" }, signal: AbortSignal.timeout(30000) });
    const queuedFor = Date.now() - started;
    assert.equal(guess.status, 200);
    assert.equal((await long).body, "up");
    const summary = await lockSummary(worker.base);
    console.log(`forged parent header: the request waited ${queuedFor} ms behind the parked holder; lendings ${summary.lendings}, parks ${summary.parks}, refusedParks ${summary.refusedParks}`);
    assert.equal(summary.lendings, 1, "only the real nested call was lent the ticket");
    assert.ok(summary.maxQueue >= 1, "the request carrying the guessed header waited in the queue behind the parked holder");
    assert.ok(queuedFor > 250, `it ran at once (${queuedFor} ms): it was lent the holder's ticket (the counters above are the proof; the wall time only guards a gross failure, 665 ms was typical)`);
    assert.equal(summary.parks, 1);
    assert.equal(summary.refusedParks, 0);
  });

  test("park attribution: an outbound call that starts after its invocation released the lock parks nothing", { timeout: 60000 }, async () => {
    await lockSummary(worker.base, true);
    assert.equal((await get(`${worker.base}/after-release/ar`)).body, "started");
    // The call itself cannot complete (the request's env handle is gone once it ended), but the host still sees the attempt: the invocation token is stale.
    const deadline = Date.now() + 15000;
    let summary = await lockSummary(worker.base);
    while (summary.refusedParks === 0 && Date.now() < deadline) {
      await sleep(100);
      summary = await lockSummary(worker.base);
    }
    console.log(`after-release call: parks ${summary.parks}, refusedParks ${summary.refusedParks}`);
    assert.equal(summary.refusedParks, 1, "its token was not the current holder's (nobody held the lock, or another request did): refused, nothing parked for it");
    assert.equal(summary.parks, 0, "no holder was parked on behalf of work that outlived its lock");
  });

  for (const kind of ["fetch", "rpc"]) {
    test(`a forged lending tag through the Durable Object ${kind} entry is not lent the lock: it goes through run() and queues behind the parked holder`, { timeout: 90000 }, async () => {
      const name = `fg-${kind}`;
      await get(`${worker.base}/counter/${name}`); // activate the object: its initialisation would otherwise be a lent call of its own
      await get(`${worker.base}/counter/${name}-long`); // and the object the long request calls
      const forged = (/** @type {string} */ parent) => post(`/__cfw/forge?kind=${kind}&name=${name}&parent=${encodeURIComponent(parent)}`).then((r) => r.json());
      const baseline = await forged("anything");
      if (kind === "fetch") assert.equal(baseline.seen, "none", "the object never sees the lending header");
      await lockSummary(worker.base, true);
      const long = get(`${worker.base}/nest/${name}-long?url=${up(1500)}`, 30000);
      await sleep(300);
      const holder = await (await fetch(`${worker.base}/__cfw/holder`)).json();
      assert.ok(holder.id, "the long request is the lock holder, parked on its outbound call");
      const guesses = [`${holder.isolate}:${holder.id}:${"0".repeat(32)}`, `${holder.isolate}:${holder.id}:${"f".repeat(32)}`, holder.id, `other:${holder.id}:${"0".repeat(32)}`];
      // Every guess is sent while the holder is parked; none is lent, so all queue behind it.
      const answers = await Promise.all(guesses.map((g) => forged(g)));
      if (kind === "fetch") answers.forEach((answer) => assert.equal(answer.seen, "none"));
      assert.equal((await long).body, "up");
      // Host counters, not wall time: every forged tag reached run() as a lending attempt and was refused (it queued like any other call); only the long request's own nested call was lent.
      const summary = await lockSummary(worker.base);
      console.log(`forged ${kind} tag: refusedLends ${summary.refusedLends}, lendings ${summary.lendings}, parks ${summary.parks}, maxQueue ${summary.maxQueue}, forged answers took ${answers.map((a) => a.ms).join("/")} ms`);
      assert.equal(summary.refusedLends, guesses.length, "every forged tag was refused");
      assert.equal(summary.lendings, 1, "only the real nested call of the long request was lent the ticket");
      assert.ok(summary.maxQueue >= 1, "the forged calls waited in the queue behind the parked holder");
    });
  }

  test("the outbound park cap (/__cfw/park-cap) returns parked time to active; without it the whole wait is credited as parked", { timeout: 90000 }, async () => {
    // A parked tree with no callee running managed code is what lending-off produces: the holder waits on its outbound call, the callee queues for the lock.
    assert.equal((await post("/__cfw/lending?disable=1")).status, 200);
    assert.equal((await post("/__cfw/lock-timeout?ms=1500")).status, 200);
    try {
      await get(`${worker.base}/counter/capped`);
      assert.equal((await post("/__cfw/park-cap?ms=300")).status, 200);
      await lockSummary(worker.base, true);
      const capped = await get(`${worker.base}/try-nest/capped?url=${up()}`, 30000);
      assert.equal(capped.headers.get("x-cfw-reason"), "lock-reentry");
      const withCap = await lockSummary(worker.base);
      console.log(`park cap 300 ms: cappedParks ${withCap.cappedParks}, credited parked time ${withCap.lastParkedMs} ms`);
      assert.equal(withCap.cappedParks, 1, "the cap fired once");
      assert.ok(withCap.lastParkedMs >= 200, `credited ${withCap.lastParkedMs} ms: the time up to the cap (300 ms) counts as parked, less timer jitter`);

      assert.equal((await post("/__cfw/park-cap?ms=0")).status, 200); // back to the configured cap (30 s)
      await lockSummary(worker.base, true);
      assert.equal((await get(`${worker.base}/try-nest/capped?url=${up()}`, 30000)).headers.get("x-cfw-reason"), "lock-reentry");
      const without = await lockSummary(worker.base);
      console.log(`default cap: cappedParks ${without.cappedParks}, credited parked time ${without.lastParkedMs} ms`);
      assert.equal(without.cappedParks, 0);
      assert.ok(without.lastParkedMs >= 1000, `credited ${without.lastParkedMs} ms: the whole wait (the 1.5 s lock timeout) is parked time below the cap`);
      assert.ok(withCap.lastParkedMs < without.lastParkedMs - 400, `the capped wait (${withCap.lastParkedMs} ms) is credited far less than the uncapped one (${without.lastParkedMs} ms)`);
    } finally {
      await post("/__cfw/park-cap?ms=0");
      await post("/__cfw/lending?disable=0");
      await post("/__cfw/lock-timeout?ms=0");
    }
    assert.equal((await get(`${worker.base}/nest/after-cap?url=${up()}`)).body, "up", "with lending back on the same call works");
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
