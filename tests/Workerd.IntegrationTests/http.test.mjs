// WT-HTTP (US-HTTP-01…09): the Http sample under `cf dev`: routing (404, 405 with Allow, typed and catch-all segments), JSON in and out, request and response
// headers (repeated headers, Set-Cookie), an unhandled exception (500 problem+json without detail, one error log line with exception fields), the body cap
// (CloudflareMaxBodyBytes = 2048 → 413) and cancellation (what `cf dev` lets us observe).
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { capWorkerd, ensurePublished, get, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Http");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker); // hard caps: the cf dev tree is killed by PID when a test or the suite overruns

before(async () => {
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
}, { timeout: 900000 });

after(() => worker?.stop());

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** @param {string} method @param {string} path @param {BodyInit} [body] @param {Record<string, string>} [headers] */
async function call(method, path, body, headers = {}) {
  const response = await fetch(`${worker.base}${path}`, { method, body, headers, signal: AbortSignal.timeout(30000) });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

describe("WT-HTTP: routing", () => {
  test("a typed segment binds, an unknown path is a 404 problem+json, a bad constraint is a 404", { timeout: 60000 }, async () => {
    const ok = await get(`${worker.base}/echo/42`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "id 42");
    const missing = await call("GET", "/nothing");
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("content-type"), "application/problem+json");
    assert.deepEqual(JSON.parse(missing.text), { type: "about:blank", title: "Not Found", status: 404 });
    assert.equal((await call("GET", "/echo/not-a-number")).status, 404);
  });

  test("a wrong method is a 405 with the Allow header of the methods that exist on that path", { timeout: 60000 }, async () => {
    const one = await call("POST", "/echo/1");
    assert.equal(one.status, 405);
    assert.equal(one.headers.get("allow"), "GET");
    assert.equal(one.headers.get("content-type"), "application/problem+json");
    const two = await call("DELETE", "/resource");
    assert.equal(two.status, 405);
    assert.equal(two.headers.get("allow"), "GET, PUT");
    assert.equal((await call("GET", "/resource")).status, 200);
    assert.equal((await call("PUT", "/resource")).status, 204);
  });

  test("a catch-all segment takes the rest of the path, URL-decoded", { timeout: 60000 }, async () => {
    assert.equal((await call("GET", "/files/a/b%20c/d.txt")).text, "path a/b c/d.txt");
  });
});

describe("WT-HTTP: JSON", () => {
  test("a JSON body is read with the source-generated context and a POCO result is written as JSON", { timeout: 60000 }, async () => {
    const r = await call("POST", "/json", JSON.stringify({ a: 10, b: ["x", "y", "z"] }), { "content-type": "application/json" });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/json");
    assert.deepEqual(JSON.parse(r.text), { sum: 13, count: 3, joined: "x+y+z" });
  });

  test("invalid JSON is the client's mistake: a 400 problem+json without the body in it", { timeout: 60000 }, async () => {
    const r = await call("POST", "/json", "{not json", { "content-type": "application/json" });
    assert.equal(r.status, 400);
    assert.equal(r.headers.get("content-type"), "application/problem+json");
    assert.doesNotMatch(r.text, /not json/);
  });
});

describe("WT-HTTP: headers", () => {
  test("request headers reach the handler (repeated ones joined) and response headers, repeated ones and two Set-Cookie headers, reach the client", { timeout: 60000 }, async () => {
    const r = await fetch(`${worker.base}/headers`, { headers: [["x-agent", "wt"], ["x-multi", "one"], ["x-multi", "two"]], signal: AbortSignal.timeout(30000) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-one"), "1");
    assert.equal(r.headers.get("x-echo-agent"), "wt");
    assert.match(r.headers.get("x-echo-multi") ?? "", /^one.*two$/, "the platform joins repeated request headers");
    assert.equal(r.headers.get("x-multi"), "a, b", "repeated response headers are delivered as one list");
    assert.deepEqual(r.headers.getSetCookie(), ["session=abc; Path=/; HttpOnly", "theme=dark; Path=/; Max-Age=60"], "Set-Cookie stays one header per cookie");
    assert.equal(await r.text(), "headers");
  });
});

describe("WT-HTTP: failures", () => {
  test("an unhandled exception is a 500 problem+json without detail and one error log entry with the exception fields", { timeout: 60000 }, async () => {
    const tag = `t${Date.now()}`;
    const r = await call("GET", `/boom?tag=${tag}`);
    assert.equal(r.status, 500);
    assert.equal(r.headers.get("content-type"), "application/problem+json");
    assert.deepEqual(JSON.parse(r.text), { type: "about:blank", title: "Internal Server Error", status: 500 });
    assert.doesNotMatch(r.text, /secret detail/);
    const deadline = Date.now() + 10000;
    while (!worker.log().includes(tag) && Date.now() < deadline) await sleep(100);
    const log = worker.log();
    assert.equal(log.split("Unhandled exception in handler Boom").length - 1, 1, "exactly one error entry");
    assert.match(log, /System\.InvalidOperationException/);
    assert.match(log, new RegExp(`secret detail ${tag}`));
    assert.match(log, /stack/);
  });
});

describe("WT-HTTP: the body cap (CloudflareMaxBodyBytes = 2048)", () => {
  test("a body of exactly the cap is accepted, one byte more is a 413 problem+json, with or without a declared length", { timeout: 60000 }, async () => {
    const ok = await call("POST", "/upload", "x".repeat(2048));
    assert.equal(ok.status, 200);
    assert.equal(ok.text, "bytes 2048");
    const declared = await call("POST", "/upload", "x".repeat(2049));
    assert.equal(declared.status, 413);
    assert.equal(declared.headers.get("content-type"), "application/problem+json");
    assert.deepEqual(JSON.parse(declared.text), { type: "about:blank", title: "Content Too Large", status: 413 });
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("y".repeat(1500))); c.enqueue(new TextEncoder().encode("y".repeat(1500))); c.close(); } });
    const chunked = await fetch(`${worker.base}/upload`, { method: "POST", body: stream, duplex: "half", signal: AbortSignal.timeout(30000) });
    assert.equal(chunked.status, 413, "an undeclared length is counted while reading");
  });
});

describe("WT-HTTP: cancellation", () => {
  const state = async () => JSON.parse((await call("GET", "/cancel-state")).text);

  test("the invocation's token fires when the invocation ends, exactly once, also when the client has gone away", { timeout: 60000 }, async () => {
    const before = await state();
    const finished = await call("GET", "/slow/80");
    assert.equal(finished.text, "slow 80");
    await sleep(200);
    const afterNormal = await state();
    assert.equal(afterNormal.completed, before.completed + 1);
    assert.equal(afterNormal.tokenCancelledAtEnd, before.tokenCancelledAtEnd + 1, "the token fired at the end of the invocation");

    // A client that aborts during an asynchronous handler: what `cf dev` lets us observe is that the handler is not interrupted (the token is not linked to the client's
    // connection locally) and that the token still fires once the invocation ends.
    const controller = new AbortController();
    const aborted = fetch(`${worker.base}/slow/600`, { signal: controller.signal }).catch((e) => String(e.name));
    await sleep(150);
    controller.abort();
    assert.equal(await aborted, "AbortError");
    await sleep(1500);
    const afterAbort = await state();
    console.log(`client abort during an async handler: started +${afterAbort.started - afterNormal.started}, completed +${afterAbort.completed - afterNormal.completed}, token fired +${afterAbort.tokenCancelledAtEnd - afterNormal.tokenCancelledAtEnd}`);
    assert.equal(afterAbort.started, afterNormal.started + 1);
    assert.equal(afterAbort.tokenCancelledAtEnd, afterNormal.tokenCancelledAtEnd + 1, "the token fired once when the invocation ended");
  });

  test("a request that is queued behind a long one and then abandoned: whether it still runs is not asserted (it depends on request.signal reaching the host, which cf dev does not guarantee), but every invocation that starts also ends with its token fired", { timeout: 60000 }, async () => {
    const before = await state();
    const long = call("GET", "/slow/1200");
    await sleep(150);
    const controller = new AbortController();
    const queued = fetch(`${worker.base}/slow/50`, { signal: controller.signal }).catch((e) => String(e.name));
    await sleep(150);
    controller.abort();
    assert.equal(await queued, "AbortError", "the client sees its own abort");
    assert.equal((await long).text, "slow 1200", "the abandoned request does not disturb the one in flight");
    await sleep(800);
    const after = await state();
    const started = after.started - before.started;
    console.log(`abandoned queued request: ${started === 1 ? "dropped before it ran" : "ran anyway"} (observation only, IMP-50)`);
    assert.equal(after.completed - before.completed, started, "every invocation that started completed");
    assert.equal(after.tokenCancelledAtEnd - before.tokenCancelledAtEnd, started, "and its token fired when it ended");
    assert.equal((await call("GET", "/echo/1")).text, "id 1", "the Worker is healthy afterwards");
  });
});
