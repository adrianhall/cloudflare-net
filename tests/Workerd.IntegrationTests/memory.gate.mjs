// The memory high-water gate (US-RT-06; PT-HEAP, PT-MEM; IMP-78: 64 MB per isolate, a user decision). Run by eng/ci.mjs as its own step (the file is not *.test.mjs, so the default
// workerd run does not pick it up twice). It measures the LINEAR wasm memory of the .NET runtime under `cf dev` with the test-hooks build (`GET /__cfw/memory`): linear memory only grows
// (20 % steps: 32, 38.4, 46.1, 55.4, 66.5 ... MiB), so its current size is the high-water mark. Profiles: PT-HEAP (hello, Orders-class requests with D1 and large results, a Durable Object
// activation) and PT-MEM (hello with 100 concurrent connections and 10 000 requests; the 1 MiB workflow step-output case of S9), each with a no-growth check. A high-water above the
// gate FAILS the step: it is a finding to report, the gate is not raised to fit. Local limits: under `cf dev` the Worker and every Durable Object of a project share one isolate and one
// linear memory, so the figure is the sum for the project and workerd does not enforce 128 MB.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { BUDGETS } from "../../eng/lib/budgets.mjs";
import { capWorkerd, ensurePublished, get, lockSummary, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const GATE_BYTES = BUDGETS.memoryMB * 1024 * 1024;
const MIB = 1024 * 1024;
const mib = (/** @type {number} */ b) => Math.round((b / MIB) * 10) / 10;
const REQUESTS = Number(process.env.CFW_PTMEM_REQUESTS ?? 10000);
const CONCURRENCY = Number(process.env.CFW_PTMEM_CONCURRENCY ?? 100);
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** @type {Awaited<ReturnType<typeof startWorkerd>> | undefined} */
let worker;
capWorkerd(() => worker, { perTestMs: 20 * 60000, suiteMs: 50 * 60000 });
/** @type {Record<string, any>} */
const results = { gateMiB: BUDGETS.memoryMB, requests: REQUESTS, concurrency: CONCURRENCY, profiles: {} };
after(() => {
  worker?.stop();
  mkdirSync(join(repoRoot, "artifacts"), { recursive: true });
  writeFileSync(join(repoRoot, "artifacts/memory-gate.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(`memory-gate: ${JSON.stringify(Object.fromEntries(Object.entries(results.profiles).map(([k, v]) => [k, `${v.highWaterMiB} MiB`])))} against ${BUDGETS.memoryMB} MiB`);
});

/** @param {string} dir */
async function fresh(dir) {
  worker?.stop();
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  worker = await startWorkerd(dir);
}
/** `count` requests with at most `width` in flight; returns the number that did not answer as expected. @param {number} count @param {number} width @param {(i: number) => Promise<boolean>} fn */
async function load(count, width, fn) {
  let next = 0;
  let failed = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (;;) {
        const i = next++;
        if (i >= count) return;
        if (!(await fn(i).catch(() => false))) failed++;
      }
    }),
  );
  return failed;
}
const linear = async () => (await lockSummary(worker?.base ?? "")).linearBytes;
/** The managed .NET heap read from inside .NET (test-hooks MemoryProbe): the figures as they are, and after a full collection (the live data). Local only. */
async function managedHeap() {
  const get1 = async (/** @type {string} */ q) => (await (await fetch(`${worker?.base}/__cfw/memory${q}`, { signal: AbortSignal.timeout(60000) })).json());
  const now = await get1("");
  const collected = await get1("?gc=1");
  const m = now.managed;
  const c = collected.managed;
  assert.ok(m && typeof m.totalMemoryBytes === "number" && m.totalMemoryBytes > 0, `the managed heap figure is present: ${JSON.stringify(now)}`);
  assert.ok(m.totalMemoryBytes <= now.linearBytes, `the managed heap (${m.totalMemoryBytes}) cannot exceed the linear memory (${now.linearBytes})`);
  assert.ok(c.totalMemoryBytes <= collected.linearBytes && typeof c.heapSizeBytes === "number" && typeof c.fragmentedBytes === "number" && typeof c.totalCommittedBytes === "number");
  return {
    totalMiB: mib(m.totalMemoryBytes),
    liveAfterGcMiB: mib(c.totalMemoryBytes),
    gcHeapSizeMiB: mib(c.heapSizeBytes),
    gcFragmentedMiB: mib(c.fragmentedBytes),
    gcCommittedMiB: mib(c.totalCommittedBytes),
    collections: [c.gen0, c.gen1, c.gen2],
    managedOfLinearPercent: Math.round((m.totalMemoryBytes / now.linearBytes) * 1000) / 10,
  };
}
const okGet = (/** @type {string} */ path, status = 200) => async () => (await fetch(`${worker?.base}${path}`, { signal: AbortSignal.timeout(60000) }).then(async (r) => (await r.text(), r.status))) === status;

/** Records a profile and enforces the gate. @param {string} name @param {number[]} samples linear bytes at the checkpoints @param {Record<string, unknown>} [extra] */
function record(name, samples, extra = {}) {
  const high = Math.max(...samples);
  results.profiles[name] = { highWaterMiB: mib(high), checkpointsMiB: samples.map(mib), ...extra };
  const heap = /** @type {any} */ (extra).managedHeap;
  console.log(`MEMORY ${name}: high-water ${mib(high)} MiB (checkpoints ${samples.map(mib).join(" -> ")}), gate ${BUDGETS.memoryMB} MiB${heap ? `; managed heap ${heap.totalMiB} MiB (live after GC ${heap.liveAfterGcMiB}, GC heap ${heap.gcHeapSizeMiB}, fragmented ${heap.gcFragmentedMiB}, committed ${heap.gcCommittedMiB})` : ""}`);
  assert.ok(high <= GATE_BYTES, `FINDING: ${name} reached ${mib(high)} MiB of linear memory, above the ${BUDGETS.memoryMB} MiB gate (the gate is not raised)`);
  assert.ok(samples.at(-1) <= samples[Math.floor(samples.length / 2)] || samples.length < 3, `${name}: linear memory still grew in the second half of the profile (${samples.map(mib).join(" -> ")} MiB): a leak, or a profile too short to settle`);
}

describe("PT-HEAP: per isolate with the S8 defaults", () => {
  test("hello: a warmed Worker", { timeout: 20 * 60000 }, async () => {
    await fresh(join(repoRoot, "samples/HelloWorker"));
    assert.equal(await load(200, 10, okGet("/hello/Ada")), 0);
    record("PT-HEAP hello", [await linear()], { managedHeap: await managedHeap() });
  });

  test("Orders class: HTTP with D1 and large typed-column results", { timeout: 20 * 60000 }, async () => {
    await fresh(join(repoRoot, "samples/Orders"));
    const samples = [];
    for (let round = 0; round < 3; round++) {
      assert.equal(await load(150, 10, okGet("/diagnostics/large")), 0);
      samples.push(await linear());
    }
    record("PT-HEAP Orders (HTTP + D1 + large results)", samples, { managedHeap: await managedHeap() });
  });

  test("a Durable Object activation (Counter: SQL, KV, RPC, fetch) with many objects", { timeout: 20 * 60000 }, async () => {
    await fresh(join(repoRoot, "samples/Counter"));
    const samples = [];
    for (let round = 0; round < 3; round++) {
      assert.equal(await load(150, 10, async (i) => (await fetch(`${worker?.base}/counter/m${i % 20}/increment`, { method: "POST", signal: AbortSignal.timeout(60000) }).then(async (r) => (await r.text(), r.status))) === 200), 0);
      samples.push(await linear());
    }
    record("PT-HEAP Durable Object (Counter, 20 objects)", samples, { managedHeap: await managedHeap(), note: "under cf dev all objects share the Worker's isolate: the figure is the sum" });
  });
});

describe("PT-MEM: under load", () => {
  test(`hello: ${CONCURRENCY} concurrent connections, ${REQUESTS} requests`, { timeout: 40 * 60000 }, async () => {
    await fresh(join(repoRoot, "samples/HelloWorker"));
    const checkpoints = [];
    const slices = 4;
    let failed = 0;
    const t0 = Date.now();
    for (let s = 0; s < slices; s++) {
      failed += await load(Math.floor(REQUESTS / slices), CONCURRENCY, async (i) => (await get(`${worker?.base}/hello/N${i % 50}`, 60000)).status === 200);
      checkpoints.push(await linear());
    }
    const seconds = Math.round((Date.now() - t0) / 100) / 10;
    const summary = await lockSummary(worker?.base ?? "");
    assert.equal(failed, 0, `${failed} request(s) failed under load`);
    assert.equal(summary.handles, 0, "no handle left after the load");
    record("PT-MEM hello (100 concurrent, 10k requests)", checkpoints, { seconds, requestsPerSecond: Math.round(REQUESTS / seconds), failed, managedHeap: await managedHeap(), maxActive: summary.maxActive, maxQueue: summary.maxQueue });
  });

  test("the 1 MiB step-output case: workflow runs whose provision step stores ~1 MiB (the platform caps a step result at 1 MiB)", { timeout: 40 * 60000 }, async () => {
    await fresh(join(repoRoot, "samples/Onboarding"));
    const post = async (/** @type {string} */ path, /** @type {unknown} */ body) => {
      const r = await fetch(`${worker?.base}${path}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(60000) });
      await r.text();
      return r.status;
    };
    let n = 0;
    const run = async () => {
      const id = `mem-${Date.now().toString(36)}-${++n}`;
      assert.equal(await post(`/onboard?id=${id}`, { name: "Ada", sleepMs: 50, padKb: 1000 }), 201);
      await sleep(300);
      assert.equal(await post(`/onboard/${id}/approve?approved=true&by=ada`), 202);
      const deadline = Date.now() + 90000;
      for (;;) {
        const s = await (await fetch(`${worker?.base}/onboard/${id}`, { signal: AbortSignal.timeout(30000) })).json();
        if (s.state === "Complete") return;
        assert.ok(s.state !== "Errored" && Date.now() < deadline, `${id}: ${JSON.stringify(s)}`);
        await sleep(150);
      }
    };
    const checkpoints = [];
    for (let round = 0; round < 4; round++) {
      await Promise.all(Array.from({ length: 5 }, run));
      checkpoints.push(await linear());
    }
    record("PT-MEM 1 MiB workflow step output (20 runs)", checkpoints, { stepOutputKiB: 1000, managedHeap: await managedHeap() });
  });
});
