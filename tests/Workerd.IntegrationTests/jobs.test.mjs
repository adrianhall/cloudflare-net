// WT-KV, WT-R2, WT-QUEUE, WT-CRON: the Jobs sample under `cf dev` with local KV, R2 and Queues (spec §14.7).
// Local cron: `cf dev` (wrangler) exposes /cdn-cgi/handler/scheduled?cron=<expression>, which fires the scheduled event; there is no clock-driven trigger to wait for.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { capWorkerd, ensurePublished, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Jobs");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker); // hard caps: the cf dev tree is killed by PID when a test or the suite overruns

before(async () => {
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true }); // fresh local KV, R2 and queues
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
}, { timeout: 900000 });

after(() => worker?.stop());

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** Wrangler prints a log line shortly after the response: wait for it instead of asserting at once. */
async function logHas(/** @type {RegExp} */ pattern, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!pattern.test(worker.log()) && Date.now() < deadline) await sleep(100);
}

/** @param {string} method @param {string} path @param {string} [body] @param {Record<string, string>} [headers] */
async function call(method, path, body, headers = {}) {
  const response = await fetch(worker.base + path, { method, body, headers, signal: AbortSignal.timeout(60000) });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/** Polls a KV key through the Worker until it has a value (queue consumers and cron run on their own schedule). @param {string} key */
async function waitForKey(key, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await call("GET", `/kv/${encodeURIComponent(key)}`);
    if (r.status === 200) return r.text;
    if (Date.now() > deadline) throw new Error(`key ${key} never appeared (last status ${r.status})\n${worker.log().slice(-1500)}`);
    await sleep(250);
  }
}

describe("WT-KV", () => {
  test("put, get, metadata, delete and a missing key", { timeout: 60000 }, async () => {
    assert.equal((await call("GET", "/kv/a")).status, 404);
    const put = await call("PUT", "/kv/a", "héllo ✓");
    assert.equal(put.status, 204);
    assert.equal(put.headers.get("x-handled-by"), "jobs", "the middleware ran");
    assert.equal(put.headers.get("x-audited"), "1", "UseWhen applied to /kv routes");
    assert.equal((await call("GET", "/kv/a")).text, "héllo ✓");
    assert.equal((await call("GET", "/kv-metadata/a")).text, '{"by":"jobs"}');
    assert.equal((await call("DELETE", "/kv/a")).status, 204);
    assert.equal((await call("GET", "/kv/a")).status, 404);
    assert.equal((await call("DELETE", "/kv/a")).status, 204, "deleting a missing key is fine");
  });

  test("list pages by prefix, limit and cursor; a ttl key is listed with its expiration", { timeout: 60000 }, async () => {
    for (const k of ["p/3", "p/1", "p/2", "q/1"]) await call("PUT", `/kv/${k.replace("/", "%2F")}${k === "p/2" ? "?ttl=120" : ""}`, k);
    const all = JSON.parse((await call("GET", "/kv?prefix=p%2F")).text);
    assert.deepEqual(all.keys, ["p/1", "p/2", "p/3"]);
    assert.equal(all.complete, true);
    const seen = [];
    let cursor = "";
    for (let i = 0; i < 5; i++) {
      const page = JSON.parse((await call("GET", `/kv?prefix=p%2F&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).text);
      seen.push(...page.keys);
      if (page.complete) break;
      assert.ok(page.cursor);
      cursor = page.cursor;
    }
    assert.deepEqual(seen, ["p/1", "p/2", "p/3"]);
  });

  test("a POCO result is serialised as JSON by the generated code", { timeout: 60000 }, async () => {
    const r = await call("GET", "/stats");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/json");
    assert.equal(JSON.parse(r.text).region, "local");
  });
});

describe("WT-R2", () => {
  test("put, get with content type and metadata, list, delete", { timeout: 60000 }, async () => {
    assert.equal((await call("GET", "/files/x.txt")).status, 404);
    const put = await call("PUT", "/files/x.txt", "file body", { "content-type": "text/plain" });
    assert.equal(put.status, 201);
    assert.ok(put.headers.get("etag"));
    const get = await call("GET", "/files/x.txt");
    assert.equal(get.text, "file body");
    assert.match(get.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(get.headers.get("x-source"), "jobs");
    const list = JSON.parse((await call("GET", "/files")).text);
    assert.deepEqual(list.files.map((/** @type {any} */ f) => [f.key, f.size, f.contentType]), [["x.txt", 9, "text/plain"]]);
    assert.equal((await call("DELETE", "/files/x.txt")).status, 204);
    assert.equal((await call("GET", "/files/x.txt")).status, 404);
  });
});

describe("WT-QUEUE", () => {
  const json = { "content-type": "application/json" };

  test("a message sent by the producer is consumed, acknowledged and processed", { timeout: 90000 }, async () => {
    assert.equal((await call("POST", "/jobs", '{"id":101,"text":"ok"}', json)).status, 202);
    assert.equal(await waitForKey("job:101"), "done:ok:attempt1");
  });

  test("a retried message is delivered again with attempts incremented", { timeout: 90000 }, async () => {
    assert.equal((await call("POST", "/jobs", '{"id":102,"text":"retry-once"}', json)).status, 202);
    assert.equal(await waitForKey("job:102"), "done:retry-once:attempt2");
    assert.match(worker.log(), /Retrying job 102 \(attempt 1\)/);
  });

  test("a single-message consumer: one message settles on its own while another is retried", { timeout: 120000 }, async () => {
    assert.equal((await call("POST", "/mails", '{"to":"ann","subject":"hello ann"}', json)).status, 202);
    assert.equal(await waitForKey("mail:ann"), "hello ann");
    assert.equal((await call("POST", "/mails", '{"to":"bad","subject":"x"}', json)).status, 202);
    const deadline = Date.now() + 30000;
    while (!/cannot send to bad/.test(worker.log()) && Date.now() < deadline) await sleep(250);
    assert.match(worker.log(), /"level":"error".*cannot send to bad/);
    assert.equal((await call("GET", "/kv/mail%3Abad")).status, 404);
  });

  test("an unhandled exception in the batch handler retries the batch and is logged", { timeout: 120000 }, async () => {
    assert.equal((await call("POST", "/jobs", '{"id":103,"text":"fail"}', json)).status, 202);
    const deadline = Date.now() + 40000;
    while (!/job failed: 103/.test(worker.log()) && Date.now() < deadline) await sleep(250);
    assert.match(worker.log(), /"level":"error".*job failed: 103/);
    assert.equal((await call("GET", "/kv/job%3A103")).status, 404);
  });
});

describe("WT-CRON", () => {
  test("the scheduled endpoint runs the handler for that expression with its schedule", { timeout: 60000 }, async () => {
    const fire = await call("GET", "/cdn-cgi/handler/scheduled?cron=*+*+*+*+*");
    assert.equal(fire.status, 200, fire.text);
    const last = await waitForKey("cron:last");
    assert.ok(Number(last) > Date.now() - 120000, `scheduled time ${last}`);
    await logHas(/"msg":"Cron \* \* \* \* \* scheduled for/);
    assert.match(worker.log(), /"msg":"Cron \* \* \* \* \* scheduled for/);
    assert.match(worker.log(), /"handler":"EveryMinute"/);
  });

  test("a synchronous cron handler and a failing one (the platform sees the failure)", { timeout: 60000 }, async () => {
    const beat = await call("GET", "/cdn-cgi/handler/scheduled?cron=*%2F5+*+*+*+*");
    assert.equal(beat.status, 200, beat.text);
    await logHas(/"msg":"Heartbeat \*\/5 \* \* \* \*"/);
    assert.match(worker.log(), /"msg":"Heartbeat \*\/5 \* \* \* \*"/);
    await call("PUT", "/kv/cron%3Apoison", "poisoned");
    const failed = await call("GET", "/cdn-cgi/handler/scheduled?cron=0+0+1+1+*");
    assert.equal(failed.status, 500, "an unhandled exception fails the scheduled event with the platform's 500");
    assert.equal(failed.text, "exception", "the platform reports a handler exception, not a host or loader error");
    await logHas(/yearly failed: poisoned/);
    await logHas(/System\.InvalidOperationException/);
    assert.match(worker.log(), /yearly failed: poisoned/);
    assert.match(worker.log(), /System\.InvalidOperationException/, "the managed exception is the one that failed the event");
    assert.doesNotMatch(worker.log(), /ReferenceError|is not defined/, "no JavaScript error of the host hides the handler's exception");
    await call("DELETE", "/kv/cron%3Apoison");
    assert.equal((await call("GET", "/cdn-cgi/handler/scheduled?cron=0+0+1+1+*")).status, 200);
    assert.equal(await waitForKey("cron:yearly"), "0 0 1 1 *");
  });
});
