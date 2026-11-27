// Unit tests of the harness pieces that need no credentials: names, manifest, listing, access config, statistics, startup gate.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { renderAccessConfig } from "../lib/access.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { findLeaks } from "../lib/leaks.mjs";
import { teardownRun } from "../lib/teardown.mjs";
import { cfApiList } from "../lib/cloudflare.mjs";
import { assertNotHooksBuild, parseDeployOutput, startupGate } from "../lib/deploy.mjs";
import { describeIdentity, failureIdentity, percentile, summarize } from "../lib/measure.mjs";
import { BUDGETS } from "../../lib/budgets.mjs";
import { MEMORY_GATE_BYTES, summarizeMemory } from "../scenarios/memory.mjs";
import { OWNED_NAME, RunManifest, namesFor, newRunId, workerNameFor } from "../lib/run.mjs";

const host = (/** @type {string} */ w) => `${w}.example.test`;

describe("run identity", () => {
  test("ids are 8 characters of [a-z0-9] and sortable by time", () => {
    const a = newRunId(Date.UTC(2026, 10, 26, 12, 0, 0), () => 0);
    const b = newRunId(Date.UTC(2026, 10, 26, 12, 0, 1), () => 0.99);
    assert.match(a, /^[a-z0-9]{8}$/);
    assert.match(b, /^[a-z0-9]{8}$/);
    assert.ok(a < b);
  });

  test("names derive from the run id and always match the owned pattern", () => {
    const n = namesFor("a1b2c3d4", host);
    assert.equal(n.worker, "cfw-e2e-a1b2c3d4-hello");
    assert.equal(n.host, "cfw-e2e-a1b2c3d4-hello.example.test");
    assert.equal(n.accessApp, n.worker);
    assert.deepEqual(n.accessPolicies, ["cfw-e2e-a1b2c3d4-hello-service"]);
    assert.ok(OWNED_NAME.test(n.worker));
    assert.ok(OWNED_NAME.test(workerNameFor(newRunId())));
  });

  test("the owned pattern refuses spike resources and other people's names", () => {
    for (const bad of ["cfnet-s1", "cfnet-spikes", "cfw-e2e-hello", "cfw-e2e-short-hello", "my-cfw-e2e-a1b2c3d4-hello", "cfw-e2e-A1B2C3D4-hello", "hello-worker"]) assert.equal(OWNED_NAME.test(bad), false, bad);
  });
});

describe("run manifest", () => {
  test("records intent before and state after acting, survives a reload, and lists live resources", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfw-runs-"));
    try {
      const m = RunManifest.create("a1b2c3d4", dir, namesFor("a1b2c3d4", host));
      m.record("access-app", m.names.accessApp, "planned");
      m.record("worker", m.names.worker, "planned");
      m.record("worker", m.names.worker, "created");
      m.note("deploy", { version: "v1" });
      const again = RunManifest.load("a1b2c3d4", dir, m.names);
      assert.equal(again.resources.length, 2);
      assert.equal(again.resources.find((r) => r.type === "worker")?.state, "created");
      assert.equal(again.live.length, 2);
      again.record("worker", again.names.worker, "deleted");
      assert.equal(again.live.length, 1);
      assert.deepEqual(RunManifest.list(dir), ["a1b2c3d4"]);
      assert.ok(!readFileSync(m.file, "utf8").toLowerCase().includes("secret"));
      assert.throws(() => RunManifest.load("zzzzzzzz", dir), /no run manifest/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("listing", () => {
  const pages = (/** @type {number[][]} */ data, withInfo = true) => async (/** @type {string} */ path) => {
    const page = Number(/page=(\d+)/.exec(path)?.[1]);
    return { result: data[page - 1] ?? [], ...(withInfo ? { result_info: { total_pages: data.length } } : {}) };
  };

  test("follows every page and reports the page count", async () => {
    const r = await cfApiList("/x", { perPage: 2, fetchPage: pages([[1, 2], [3, 4], [5]]) });
    assert.deepEqual(r.items, [1, 2, 3, 4, 5]);
    assert.equal(r.pages, 3);
  });

  test("without result_info it stops at the first short page, and on a repeated page", async () => {
    assert.equal((await cfApiList("/x", { perPage: 2, fetchPage: pages([[1, 2], [3]], false) })).items.length, 3);
    const same = async () => ({ result: [1, 2] });
    assert.equal((await cfApiList("/x", { perPage: 2, fetchPage: same })).items.length, 2);
  });

  test("a failing page is an error, never a partial list", async () => {
    await assert.rejects(cfApiList("/x", { perPage: 1, fetchPage: async (p) => { if (p.includes("page=2")) throw new Error("boom"); return { result: [1], result_info: { total_pages: 3 } }; } }), /boom/);
  });
});

describe("access config and statistics", () => {
  test("the access config references the token id, the host and the policy, and never a secret", () => {
    const text = renderAccessConfig(namesFor("a1b2c3d4", host), "token-id-1");
    assert.match(text, /token_id: "token-id-1"/);
    assert.match(text, /decision: "non_identity"/);
    assert.match(text, /cfw-e2e-a1b2c3d4-hello\.example\.test/);
    assert.doesNotMatch(text, /client_secret|CF-Access-Client/i);
  });

  test("percentiles and summaries", () => {
    assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
    assert.equal(percentile([10, 20], 95), 19.5);
    assert.ok(Number.isNaN(percentile([], 50)));
    assert.deepEqual(summarize([1, 2, 3, 4]), { n: 4, min: 1, p50: 2.5, p95: 3.85, max: 4, mean: 2.5 });
  });

  test("the startup gate is one gate of 500 ms for JIT and AOT, with no warn band (IMP-78)", () => {
    assert.deepEqual([startupGate(20), startupGate(121), startupGate(200), startupGate(500), startupGate(501), startupGate(null)], ["pass", "pass", "pass", "pass", "fail", "unknown"]);
    assert.equal(BUDGETS.startupMs, 500);
    assert.equal(BUDGETS.coldCpuMs, 15000);
  });

  test("cf deploy output is parsed", () => {
    const p = parseDeployOutput("Total Upload: 2779.7 KiB / gzip: 1049.1 KiB\nWorker Startup Time: 23 ms\nCurrent Version ID: abc-123\n");
    assert.deepEqual(p, { versionId: "abc-123", startupTimeMs: 23, uploadRawKiB: 2779.7, uploadGzipKiB: 1049.1 });
  });
});

describe("teardown guard", () => {
  /** @param {{ code: number, listed: boolean }} o */
  async function run(o) {
    const dir = mkdtempSync(join(tmpdir(), "cfw-runs-"));
    try {
      const m = RunManifest.create("a1b2c3d4", dir, namesFor("a1b2c3d4", host));
      m.record("access-app", m.names.accessApp, "created");
      m.record("worker", m.names.worker, "created");
      /** @type {string[][]} */
      const commands = [];
      const lines = /** @type {string[]} */ ([]);
      const result = await teardownRun(m, {
        log: (l) => lines.push(l),
        deps: {
          runCommand: /** @type {any} */ (async (/** @type {string} */ c, /** @type {string[]} */ a) => (commands.push([c, ...a]), { code: o.code, output: "", timedOut: false })),
          listAll: /** @type {any} */ (async () => ({ scripts: { items: o.listed ? [{ id: m.names.worker }] : [], pages: 1 }, domains: { items: [], pages: 1 } })),
        },
      });
      return { result, commands, lines, access: m.resources.find((r) => r.type === "access-app")?.state, manifest: RunManifest.load("a1b2c3d4", dir, m.names) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a failed Worker delete stops before Access, keeps the manifest and reports loudly", async () => {
    const r = await run({ code: 1, listed: true });
    assert.equal(r.result.ok, false);
    assert.equal(r.commands.length, 1);
    assert.equal(r.access, "created");
    assert.ok(r.lines.some((l) => l.startsWith("TEARDOWN INCOMPLETE")));
    assert.equal(r.manifest.live.length, 2);
  });

  test("a Worker that is still listed after a successful delete command also stops", async () => {
    const r = await run({ code: 0, listed: true });
    assert.equal(r.result.ok, false);
    assert.equal(r.access, "created");
  });
});

describe("deploy refuses a test-hooks build (CFW2014)", () => {
  test("by manifest flag or by the hook module, before cf deploy", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfw-worker-"));
    try {
      mkdirSync(join(dir, "dotnet"), { recursive: true });
      writeFileSync(join(dir, "dotnet/stage-manifest.json"), '{"testHooks":false}');
      assert.doesNotThrow(() => assertNotHooksBuild(dir));
      writeFileSync(join(dir, "dotnet/stage-manifest.json"), '{"testHooks":true}');
      assert.throws(() => assertNotHooksBuild(dir), /CFW2014/);
      writeFileSync(join(dir, "dotnet/stage-manifest.json"), '{"testHooks":false}');
      writeFileSync(join(dir, "host-test-hooks.mjs"), "");
      assert.throws(() => assertNotHooksBuild(dir), /CFW2014/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("evidence sanitising", () => {
  test("the home directory, the repo root and tokens never reach a results file", () => {
    const text = "Error at /Users/jane/work/repo/eng/x.mjs:1 (/Users/jane/.cache) Bearer abcdefghijklmnopqrstuvwxyz and client_secret: 0123456789abcdef0123 end";
    const out = sanitize(text, { home: "/Users/jane", repo: "/Users/jane/work/repo" });
    assert.equal(out, "Error at <repo>/eng/x.mjs:1 (<home>/.cache) Bearer <redacted> and client_secret: <redacted> end");
    assert.equal(sanitize("plain text 200 ok", { home: "/Users/jane", repo: "/r/x" }), "plain text 200 ok");
  });
});

describe("orders run identity and leak search", () => {
  test("an orders run owns a worker and a d1 database with owned names and its names survive a reload", () => {
    const names = namesFor("a1b2c3d4", host, "orders");
    assert.equal(names.worker, "cfw-e2e-a1b2c3d4-orders");
    assert.equal(names.d1, "cfw-e2e-a1b2c3d4-db");
    assert.ok(OWNED_NAME.test(names.worker) && OWNED_NAME.test(names.d1 ?? ""));
    assert.equal(namesFor("a1b2c3d4", host).d1, undefined);
    // The fulfilment resources (the reference app): the workflow follows the worker name, the Durable Object namespace is verified by script, and the queue is per run
    // (the sample's order-events is renamed with CFW_QUEUE_ORDER_EVENTS).
    assert.equal(names.workflow, "cfw-e2e-a1b2c3d4-orders-order-workflow");
    assert.equal(names.durableObjects, true);
    assert.equal(names.queue, "cfw-e2e-a1b2c3d4-orders-q");
    assert.equal(OWNED_NAME.test(names.queue ?? ""), true);
    assert.equal(namesFor("a1b2c3d4", host).queue, undefined);
    assert.equal(namesFor("a1b2c3d4", host, "wf").queue, undefined);
    const dir = mkdtempSync(join(tmpdir(), "cfw-runs-"));
    try {
      const m = RunManifest.create("a1b2c3d4", dir, names);
      m.record("d1", names.d1 ?? "", "created");
      m.record("queue", names.queue ?? "", "planned");
      assert.equal(RunManifest.load("a1b2c3d4", dir).live.some((r) => r.type === "queue"), true);
      const again = RunManifest.load("a1b2c3d4", dir);
      assert.deepEqual(again.names, names);
      assert.equal(again.live[0].type, "d1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("findLeaks finds a secret in files and texts (also base64 and JSON-escaped) and reports where, never the value", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfw-leaks-"));
    try {
      const secret = 'sec"ret-0123456789';
      writeFileSync(join(dir, "clean.txt"), "nothing here");
      writeFileSync(join(dir, "plain.txt"), `token=${secret}`);
      writeFileSync(join(dir, "b64.txt"), Buffer.from(secret).toString("base64"));
      writeFileSync(join(dir, "json.txt"), JSON.stringify({ v: secret }));
      const r = findLeaks(secret, { paths: [dir], texts: { "output A": "fine", "output B": `x ${secret} y` } });
      assert.equal(r.checked, 6);
      assert.deepEqual(r.found.map((f) => f.split("/").pop()).sort(), ["b64.txt", "json.txt", "output B", "plain.txt"]);
      assert.ok(!JSON.stringify(r).includes(secret));
      assert.deepEqual(findLeaks("absent-value-123", { paths: [dir] }).found, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("failure identity", () => {
  test("a host answer is told from a platform answer by x-cfw-reason and the problem+json body", () => {
    const host = failureIdentity({ status: 503, headers: { "x-cfw-reason": "lock-timeout", "retry-after": "1", "content-type": "application/problem+json; charset=utf-8", server: "cloudflare", "cf-ray": "abc-AMS" }, body: '{"title":"Service Unavailable"}' });
    assert.deepEqual([host.cfwReason, host.retryAfter, host.problemJson, host.cfRay], ["lock-timeout", "1", true, "abc-AMS"]);
    const platform = failureIdentity({ status: 503, headers: { server: "cloudflare", "content-type": "text/plain; charset=UTF-8", "cf-ray": "def-AMS" }, body: "error code: 1102 \n" });
    assert.deepEqual([platform.cfwReason, platform.problemJson, platform.bodyExcerpt], [null, false, "error code: 1102 "]);
    assert.match(describeIdentity(platform), /x-cfw-reason -, .*cf-ray def-AMS, not problem\+json .*error code: 1102/);
  });
});

describe("deployed memory summary (IMP-80)", () => {
  const MIB = 1048576;
  const group = (/** @type {string} */ eventType, /** @type {string} */ status, /** @type {number} */ requests, /** @type {number} */ p50, /** @type {number} */ p999) => ({ eventType, status, requests, errors: 0, memoryP50: p50 * MIB, memoryP90: p50 * MIB, memoryP99: p999 * MIB, memoryP999: p999 * MIB, cpuP50: 1, cpuP999: 2 });

  test("the gate is 64 MiB; P999 is the worst group's; a figure above it is flagged and exceededMemory is counted", () => {
    assert.equal(MEMORY_GATE_BYTES, 64 * MIB);
    const ok = summarizeMemory("hello", { groups: [group("fetch", "ok", 90, 40, 50), group("fetch", "exceededMemory", 2, 60, 70)], requests: 92, polls: 2, caughtUp: true }, 92);
    assert.equal(ok.memoryMiB.p999, 70);
    assert.equal(ok.overGate, true);
    assert.equal(ok.exceededMemoryInvocations, 2);
    assert.deepEqual(ok.statuses, { ok: 90, exceededMemory: 2 });
    const fine = summarizeMemory("hello", { groups: [group("fetch", "ok", 100, 40.04, 63.9)], requests: 100, polls: 1, caughtUp: true }, 100);
    assert.equal(fine.overGate, false);
    assert.equal(fine.memoryMiB.p50, 40);
  });

  test("no data is reported as NaN, not as a pass", () => {
    const none = summarizeMemory("todo", { groups: [], requests: 0, polls: 1, caughtUp: false }, 100);
    assert.ok(Number.isNaN(none.memoryMiB.p999));
    assert.equal(none.overGate, false);
    assert.equal(none.caughtUp, false);
  });
});

