// WT-DO: the Counter sample's Durable Object under `cf dev`: RPC (sync and async, defaults, errors), SQL and key-value storage with a transaction, ids, the object's
// own fetch, init ordering (DEC-74) and alarms.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { capWorkerd, ensurePublished, get, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Counter");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker); // hard caps: the cf dev tree is killed by PID when a test or the suite overruns

before(async () => {
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
}, { timeout: 900000 });

after(() => worker?.stop());

const post = (/** @type {string} */ path) => fetch(`${worker.base}${path}`, { method: "POST", signal: AbortSignal.timeout(30000) }).then(async (r) => ({ status: r.status, body: await r.text() }));
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

describe("WT-DO", () => {
  test("RPC: an asynchronous method with a default argument, a synchronous one, and state kept per object name", { timeout: 60000 }, async () => {
    assert.equal((await get(`${worker.base}/counter/rpc-a`)).body, "0");
    assert.equal((await post("/counter/rpc-a/increment")).body, "1", "the default argument of IncrementAsync(long by = 1)");
    assert.equal((await post("/counter/rpc-a/increment?by=41")).body, "42");
    assert.equal((await get(`${worker.base}/counter/rpc-a`)).body, "42");
    assert.equal((await get(`${worker.base}/counter/rpc-b`)).body, "0", "another name is another object");
  });

  test("the object's own fetch (stub.FetchAsync) answers with its statistics and the platform id", { timeout: 60000 }, async () => {
    await post("/counter/rpc-c/increment?by=3");
    const r = await get(`${worker.base}/counter/rpc-c/stats`);
    assert.equal(r.status, 200);
    const stats = JSON.parse(r.body);
    assert.equal(stats.count, 3);
    assert.equal(stats.inits, 1);
    assert.match(stats.id, /^[0-9a-f]{64}$/);
  });

  test("init ordering (DEC-74): OnInitAsync ran exactly once before the first event, even when the first events arrive concurrently", { timeout: 60000 }, async () => {
    const replies = await Promise.all(Array.from({ length: 8 }, () => post("/counter/init-race/increment")));
    assert.deepEqual(replies.map((r) => r.status), Array.from({ length: 8 }, () => 200));
    assert.deepEqual([...replies.map((r) => Number(r.body))].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8], "every increment saw an initialised table");
    const info = (await get(`${worker.base}/counter/init-race/info`)).body.split(",");
    assert.equal(info[2], "1", "inits");
  });

  test("an asynchronous RPC with a .NET timer inside the object", { timeout: 60000 }, async () => {
    assert.equal((await post("/counter/slow-a/slow?by=5&ms=60")).body, "5");
    const burst = await Promise.all(Array.from({ length: 4 }, () => post("/counter/slow-b/slow?by=1&ms=40")));
    assert.deepEqual([...burst.map((r) => Number(r.body))].sort((a, b) => a - b), [1, 2, 3, 4]);
  });

  test("storage: a transaction over SQL and key-value commits together; an exception rolls both back", { timeout: 60000 }, async () => {
    assert.equal((await post("/counter/tx/set?value=10")).body, "10,10,10");
    assert.equal((await post("/counter/tx/set?value=99&fail=1")).body, "-1,10,10", "rolled back: SQL and key-value kept their values");
    assert.equal((await get(`${worker.base}/counter/tx/keys?prefix=last`)).body, "last-set");
    assert.equal((await get(`${worker.base}/counter/tx/keys?prefix=nothing`)).body, "");
    assert.equal((await get(`${worker.base}/counter/tx/keys`)).body, "inits,last-set");
  });

  test("ids: a unique id and its string address the same object; a name-based id keeps its name", { timeout: 60000 }, async () => {
    assert.equal((await get(`${worker.base}/unique`)).body, "64,7,fixed");
  });

  test("an exception in an RPC method reaches the caller as a DurableObjectException with its message, and is logged once with its fields", { timeout: 60000 }, async () => {
    const r = await get(`${worker.base}/fail/err-1`);
    assert.equal(r.status, 502);
    assert.match(r.body, /boom from the object/);
    const deadline = Date.now() + 10000;
    while (!/Unhandled exception in Durable Object rpc/.test(worker.log()) && Date.now() < deadline) await sleep(100);
    const log = worker.log(); // wrangler prints console.error lines with escaped quotes: match the text, not the JSON punctuation
    assert.match(log, /Unhandled exception in Durable Object rpc/);
    assert.match(log, /System\.InvalidOperationException/);
    assert.match(log, /boom from the object/);
    assert.equal(log.split("Unhandled exception in Durable Object rpc").length - 1, 1, "logged once");
  });

  test("alarms: SetAlarmAsync fires AlarmAsync (the count is reset, once), the alarm time is readable, and a cancelled alarm does not fire", { timeout: 60000 }, async () => {
    await post("/counter/alarm-a/increment?by=9");
    assert.equal((await post("/counter/alarm-a/alarm?ms=300")).status, 204);
    const [alarms0, time0] = (await get(`${worker.base}/counter/alarm-a/info`)).body.split(",").map(Number);
    assert.equal(alarms0, 0);
    assert.ok(time0 > Date.now() - 1000 && time0 < Date.now() + 5000, `alarm time ${time0}`);
    const deadline = Date.now() + 20000;
    let info = [0, 0];
    while (info[0] === 0 && Date.now() < deadline) {
      await sleep(200);
      info = (await get(`${worker.base}/counter/alarm-a/info`)).body.split(",").map(Number);
    }
    assert.equal(info[0], 1, "the alarm fired once");
    assert.equal(info[1], -1, "the alarm time is cleared once it fired");
    assert.equal((await get(`${worker.base}/counter/alarm-a`)).body, "0", "AlarmAsync reset the count");
    assert.match(worker.log(), /"msg":"Alarm fired \(retry 0\), count reset"/);

    await post("/counter/alarm-b/increment?by=4");
    await post("/counter/alarm-b/alarm?ms=400");
    await post("/counter/alarm-b/alarm?ms=-1");
    await sleep(1200);
    assert.equal((await get(`${worker.base}/counter/alarm-b`)).body, "4", "a cancelled alarm does not fire");
    assert.equal((await get(`${worker.base}/counter/alarm-b/info`)).body.split(",")[0], "0");
  });
  test("a failing alarm is retried by the platform: the failure is logged, the state is untouched, and the retry reports its retry count", { timeout: 120000 }, async () => {
    await post("/counter/alarm-f/increment?by=6");
    assert.equal((await post("/counter/alarm-f/alarm?ms=200&failures=1")).status, 204);
    const deadline = Date.now() + 90000;
    let info = [0, 0];
    while (info[0] === 0 && Date.now() < deadline) {
      await sleep(500);
      info = (await get(`${worker.base}/counter/alarm-f/info`)).body.split(",").map(Number);
    }
    assert.equal(info[0], 1, "the retry succeeded: the alarm ran to completion once");
    assert.equal((await get(`${worker.base}/counter/alarm-f`)).body, "0", "the successful retry reset the count");
    const log = worker.log();
    assert.match(log, /alarm failure on purpose \(retry 0\)/, "the first delivery failed and was logged");
    assert.match(log, /"msg":"Alarm fired \(retry 1\), count reset"/, "the platform's retry reported retry count 1");
  });
});
