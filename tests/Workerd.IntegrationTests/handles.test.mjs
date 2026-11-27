// CT-HANDLES (US-RT-06): the JS handle table (small integers that stand for env, ctx, request and result objects on the .NET side) must not leak. After N requests of each entry kind
// (Worker fetch, Durable Object RPC and fetch, queue consumer, cron, workflow step run) with nothing in flight, the host's own count of live handles, read from the host summary of the
// test-hooks build, is back at its baseline; and it does not grow between N/2 and N. The spec's loop is 100 k requests: here N is a few hundred per kind (CFW_HANDLE_REQUESTS), because
// the table releases a handle per request and a leak of one handle per request shows up at any N; the long loop is the nightly PT-MEM profile.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { capWorkerd, ensurePublished, lockSummary, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const N = Number(process.env.CFW_HANDLE_REQUESTS ?? 300);
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** @type {Awaited<ReturnType<typeof startWorkerd>> | undefined} */
let worker;
capWorkerd(() => worker, { perTestMs: 300000, suiteMs: 25 * 60000 });
after(() => worker?.stop());

/** @param {string} dir */
async function fresh(dir) {
  worker?.stop();
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
}
const send = async (/** @type {string} */ method, /** @type {string} */ path, /** @type {string | undefined} */ body) => {
  const r = await fetch(`${worker?.base}${path}`, { method, body, headers: body ? { "content-type": "application/json" } : {}, signal: AbortSignal.timeout(60000) });
  await r.text();
  return r.status;
};
/** Runs `count` calls, `width` at a time. @param {number} count @param {number} width @param {(i: number) => Promise<unknown>} fn */
async function batch(count, width, fn) {
  for (let i = 0; i < count; i += width) await Promise.all(Array.from({ length: Math.min(width, count - i) }, (_, k) => fn(i + k)));
}
/** The live handle count once nothing is in flight (a handle of a finished request is released a moment after its response). */
async function quiescent() {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    const s = await lockSummary(worker?.base ?? "");
    if (s.handles === last && s.active === 0 && s.queued === 0) return s.handles;
    last = s.handles;
    await sleep(250);
  }
  return last;
}
/** Measures the table across the loop. @param {string} kind @param {(i: number) => Promise<unknown>} fn @param {() => Promise<void>} [settle] */
async function measure(kind, fn, settle = async () => {}) {
  await batch(10, 5, fn); // warm up: whatever the runtime itself holds is part of the baseline
  await settle();
  const baseline = await quiescent();
  await batch(Math.floor(N / 2), 10, fn);
  await settle();
  const half = await quiescent();
  await batch(N - Math.floor(N / 2), 10, fn);
  await settle();
  const end = await quiescent();
  console.log(`CT-HANDLES ${kind}: N=${N}, handles baseline ${baseline}, after N/2 ${half}, after N ${end}`);
  assert.equal(end, baseline, `${kind}: the handle table must return to its baseline (${baseline}), not grow with the requests (${end})`);
  assert.ok(half <= baseline, `${kind}: no growth by N/2`);
}

describe("CT-HANDLES", () => {
  test("Worker fetch, queue consumer and cron (samples/Jobs)", { timeout: 600000 }, async () => {
    await fresh(join(repoRoot, "samples/Jobs"));
    await measure("fetch", async (i) => assert.equal(await send("GET", `/kv/h${i % 5}`), i % 5 === 99 ? 200 : 404));
    let sent = 0;
    await measure(
      "queue",
      async () => assert.equal(await send("POST", "/jobs", JSON.stringify({ id: 9000 + ++sent, text: "handles" })), 202),
      async () => {
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
          const r = await fetch(`${worker?.base}/kv/job:${9000 + sent}`, { signal: AbortSignal.timeout(30000) });
          await r.text();
          if (r.status === 200) return;
          await sleep(300);
        }
        assert.fail(`the consumer never stored job ${9000 + sent}`);
      },
    );
    await measure("cron", async () => assert.equal(await send("GET", "/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"), 200));
  });

  test("Durable Object RPC and fetch (samples/Counter)", { timeout: 600000 }, async () => {
    await fresh(join(repoRoot, "samples/Counter"));
    await measure("DO RPC", async (i) => assert.equal(await send("POST", `/counter/h${i % 7}/increment`), 200));
    await measure("DO fetch", async (i) => assert.equal(await send("GET", `/counter/h${i % 7}/stats`), 200));
  });

  test("workflow step runs (samples/Onboarding)", { timeout: 900000 }, async () => {
    await fresh(join(repoRoot, "samples/Onboarding"));
    let n = 0;
    const run = async () => {
      const id = `ct-${Date.now().toString(36)}-${++n}`;
      assert.equal(await send("POST", `/onboard?id=${id}`, JSON.stringify({ name: "Ada", sleepMs: 50 })), 201);
      await sleep(400);
      assert.equal(await send("POST", `/onboard/${id}/approve?approved=true&by=ada`), 202);
      const deadline = Date.now() + 60000;
      for (;;) {
        const r = await fetch(`${worker?.base}/onboard/${id}`, { signal: AbortSignal.timeout(30000) });
        const s = await r.json();
        if (s.state === "Complete" || s.state === "Errored") return assert.equal(s.state, "Complete");
        assert.ok(Date.now() < deadline, `${id} did not finish: ${JSON.stringify(s)}`);
        await sleep(150);
      }
    };
    // Workflow runs are slower: the loop is a tenth of N (each run has several steps, so it still crosses the table hundreds of times).
    const saved = Math.max(20, Math.floor(N / 10));
    await run();
    const baseline = await quiescent();
    await batch(saved, 10, run);
    const end = await quiescent();
    console.log(`CT-HANDLES workflow: ${saved} runs, handles baseline ${baseline}, after ${end}`);
    assert.equal(end, baseline, "the handle table returns to its baseline after the workflow runs");
  });
});
