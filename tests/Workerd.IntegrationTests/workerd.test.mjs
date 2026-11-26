// Workerd integration tests against samples/HelloWorker under `cf dev` (spec §14.7).
//   WT-QUICKSTART  hello served          WT-ASYNC-SEQ  sequential async calls on one isolate (timer pump)
//   WT-ASYNC-PAR   K overlapping async calls, FIFO and bodies (DEC-69)      WT-NOCODEGEN  no runtime codegen: log, scan, negative
// Environment: CFW_BURSTS (default 50) bursts per cell; CFW_SAMPLE_DIR; CFW_FORCE_PUBLISH=1.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runCommand } from "../../eng/lib/proc.mjs";
import { ensurePublished, get, repoRoot, sampleDir, startUpstream, startWorkerd } from "./lib/fixture.mjs";

const BURSTS = Number(process.env.CFW_BURSTS ?? 50);
const PAR_DELAY_MS = 20;
const STAGGER_MS = 15;

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
/** @type {Awaited<ReturnType<typeof startUpstream>>} */
let upstream;

before(async () => {
  await ensurePublished();
  upstream = await startUpstream();
  worker = await startWorkerd();
}, { timeout: 900000 });

after(async () => {
  worker?.stop();
  await upstream?.close();
});

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
const upstreamUrl = (ms = PAR_DELAY_MS) => encodeURIComponent(`${upstream.url}/x?ms=${ms}`);
const hungInLog = () => /hung|would never generate a response|Disallowed operation|10021/i.test(worker.log());

describe("WT-QUICKSTART", () => {
  test("hello is served; unknown paths are 404 problem+json; wrong methods are 405", { timeout: 60000 }, async () => {
    const hello = await get(`${worker.base}/hello/Ada`);
    assert.equal(hello.status, 200);
    assert.equal(hello.body, "Hello, Ada!");
    const missing = await get(`${worker.base}/nothing`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("content-type"), "application/problem+json");
    const post = await fetch(`${worker.base}/hello/Ada`, { method: "POST", signal: AbortSignal.timeout(30000) });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
  });

  test("an awaited fetch to a local upstream works", { timeout: 60000 }, async () => {
    const r = await get(`${worker.base}/fetch?url=${upstreamUrl(10)}`);
    assert.equal(r.status, 200);
    assert.equal(r.body, "upstream 200: up");
    assert.ok(upstream.hits() >= 1);
  });
});

describe("WT-ASYNC-SEQ", () => {
  test("sequential async requests of every shape succeed on one isolate with no awaited I/O after the managed call returns", { timeout: 300000 }, async () => {
    // Mixed: a .NET Task.Delay only, an awaited JS promise (host fetch), and a sync route between them.
    const plan = [];
    for (let i = 0; i < 12; i++) {
      plan.push({ path: `/delay/${5 + i}`, expect: `delayed ${5 + i} ms` });
      if (i % 3 === 0) plan.push({ path: `/fetch?url=${upstreamUrl(5)}`, expect: "upstream 200: up" });
      if (i % 4 === 0) plan.push({ path: `/hello/seq${i}`, expect: `Hello, seq${i}!` });
    }
    assert.ok(plan.length >= 5);
    for (const step of plan) {
      const r = await get(worker.base + step.path);
      assert.equal(r.status, 200, `${step.path}: ${r.body}`);
      assert.equal(r.body, step.expect);
    }
    assert.equal(hungInLog(), false, "the host log reports a hung request");
  });
});

/**
 * One burst of K overlapping requests, sent `STAGGER_MS` apart so arrival order is the send order; returns the replies in send order.
 * @param {number} k
 * @param {(i: number) => string} pathFor
 */
async function burst(k, pathFor) {
  const replies = await Promise.all(
    Array.from({ length: k }, async (_, i) => {
      await sleep(i * STAGGER_MS);
      const r = await get(worker.base + pathFor(i), 120000);
      return { i, ...r };
    }),
  );
  return replies;
}

describe("WT-ASYNC-PAR", () => {
  for (const variant of ["timer", "fetch"]) {
    for (const k of [2, 4, 8, 16]) {
      test(`${variant}: K=${k}, ${BURSTS} bursts: all succeed with correct bodies in FIFO order`, { timeout: 900000 }, async () => {
        const path = (/** @type {number} */ i) => (variant === "timer" ? `/delay/${PAR_DELAY_MS}` : `/fetch?url=${upstreamUrl()}`);
        const expected = variant === "timer" ? `delayed ${PAR_DELAY_MS} ms` : "upstream 200: up";
        for (let b = 0; b < BURSTS; b++) {
          // Every other burst adds sync requests, which bypass the lock (mixed sync/async).
          const mixed = b % 2 === 1;
          const replies = await burst(k, (i) => (mixed && i % 3 === 1 ? `/hello/mix${i}` : path(i)));
          const orders = [];
          for (const r of replies) {
            const isSync = mixed && r.i % 3 === 1;
            assert.equal(r.status, 200, `burst ${b} request ${r.i}: ${r.body}`);
            assert.equal(r.body, isSync ? `Hello, mix${r.i}!` : expected, `burst ${b} request ${r.i}`);
            if (!isSync) orders.push(Number(r.headers.get("x-start-order")));
          }
          // The async calls ran one at a time in arrival order: the isolate-wide start counter rises by one per async request.
          for (let j = 1; j < orders.length; j++) assert.equal(orders[j], orders[j - 1] + 1, `burst ${b}: handler start order ${orders.join(",")} is not FIFO`);
        }
        const probe = await get(`${worker.base}/hello/probe`);
        assert.equal(probe.body, "Hello, probe!", "recovery probe after the cell");
        assert.equal(hungInLog(), false, "the host log reports a hung request");
      });
    }
  }
});

describe("WT-NOCODEGEN", () => {
  const scanTool = join(repoRoot, "src/Cloudflare.Workers.Sdk/tools/cfw-scan.mjs");
  const runtimeVersion = () => JSON.parse(readFileSync(join(sampleDir, "bin/worker/dotnet/stage-manifest.json"), "utf8")).runtime;

  test("the worker serves requests without any codegen error in the log", { timeout: 60000 }, async () => {
    await get(`${worker.base}/hello/nocodegen`);
    await get(`${worker.base}/delay/5`);
    assert.doesNotMatch(worker.log(), /code generation|EvalError|Disallowed operation|10021|cfw: runtime code generation|cfw: Node module/i);
  });

  test("cfw-scan of the Worker folder has no unreviewed finding", { timeout: 60000 }, async () => {
    const r = await runCommand("node", [scanTool, join(sampleDir, "bin/worker"), "--runtime", runtimeVersion()], { timeoutMs: 30000 });
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /0 finding\(s\)/);
  });

  test("negative: an injected new Function / eval is detected as CFW2004", { timeout: 60000 }, async () => {
    const copy = mkdtempSync(join(tmpdir(), "cfw-nocodegen-"));
    try {
      cpSync(join(sampleDir, "bin/worker"), join(copy, "worker"), { recursive: true });
      appendFileSync(join(copy, "worker/host-entries.mjs"), '\nexport const injected = new Function("return 1");\nexport const injected2 = eval("2");\n');
      const r = await runCommand("node", [scanTool, join(copy, "worker"), "--runtime", runtimeVersion()], { timeoutMs: 30000 });
      assert.equal(r.code, 1, r.output);
      assert.match(r.output, /error CFW2004: \[new-Function\]/);
      assert.match(r.output, /error CFW2004: \[eval\]/);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
