// WT-D1: the Orders sample under `cf dev` with a local D1 (spec §14.7). Runs the shared parity script
// (tests/Parity/orders-script.json) and compares with the golden file the CoreCLR suite (D1 fake) also checks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runCommand } from "../../eng/lib/proc.mjs";
import { findLeaks } from "../../eng/e2e/lib/leaks.mjs";
import { capWorkerd, deadline, diagnostics, ensurePublished, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Orders");
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b"; // pinned in samples/Orders/cloudflare.config.ts
const script = JSON.parse(readFileSync(join(repoRoot, "tests/Parity/orders-script.json"), "utf8")).steps;
const golden = JSON.parse(readFileSync(join(repoRoot, "tests/Parity/orders-script.expected.json"), "utf8"));

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker); // hard caps: the cf dev tree is killed by PID when a test or the suite overruns

// A throwaway secret for the local run: generated here, written to the git-ignored .dev.vars next to the config, removed afterwards, never committed.
const secret = `local-throwaway-${randomBytes(18).toString("hex")}`;
const devVars = join(dir, ".dev.vars");

before(async () => {
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true }); // a fresh local database
  await ensurePublished(dir);
  writeFileSync(devVars, `API_TOKEN=${secret}\n`, { mode: 0o600 });
  worker = await startWorkerd(dir);
  const r = await runCommand(join(dir, "node_modules/.bin/cf"), ["d1", "migrations", "apply", LOCAL_D1_ID, "--local", "--dir", "Migrations"], { cwd: dir, timeoutMs: 120000 });
  if (r.code !== 0) throw new Error(`migrations failed:\n${r.output.slice(-1500)}`);
}, { timeout: 900000 });

after(() => {
  worker?.stop();
  rmSync(devVars, { force: true });
});

const normalise = (/** @type {string} */ text) => text.replace(/"createdAt":"[^"]*"/g, '"createdAt":"<ts>"').replace(/statement -?\d+/g, "statement <n>");

/** @param {any} step */
async function run(step) {
  const raw = step.raw ?? (step.body === undefined ? undefined : JSON.stringify(step.body));
  const response = await fetch(worker.base + step.path, { method: step.method, body: raw, headers: raw === undefined ? {} : { "content-type": "application/json" }, signal: AbortSignal.timeout(60000) });
  return { name: step.name, status: response.status, body: normalise(await response.text()) };
}

describe("WT-D1", () => {
  test("the parity script gives the same results as the D1 fake (small JSON frames and large typed columns, batch rollback, int64 boundary)", { timeout: 120000 }, async () => {
    const actual = [];
    for (const step of script) actual.push(await run(step));
    assert.deepEqual(actual, golden);
  });

  test("Orders keeps working on the same isolate and logs one JSON object per entry, without any codegen error", { timeout: 60000 }, async () => {
    const r = await fetch(`${worker.base}/orders/count`, { signal: AbortSignal.timeout(30000) });
    assert.equal(r.status, 200);
    assert.match(worker.log(), /"msg":"dotnet\.started"/);
    assert.match(worker.log(), /"msg":"Created order 1 for Ada/);
    assert.doesNotMatch(worker.log(), /code generation|EvalError|Disallowed operation|10021/i);
  });

  test("a [Secret] from .dev.vars guards the admin route: 401 without or with a wrong key, 204 with the right one, and the value is in no log line, manifest, fragment, size report or response", { timeout: 60000 }, async () => {
    const created = await fetch(`${worker.base}/orders`, { method: "POST", body: JSON.stringify({ customer: "Del", amountCents: 1, note: null }), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30000) });
    const { id } = await created.json();
    const del = (/** @type {number} */ n, /** @type {Record<string, string>} */ headers = {}) => fetch(`${worker.base}/orders/${n}`, { method: "DELETE", headers, signal: AbortSignal.timeout(30000) });
    const none = await del(id);
    assert.equal(none.status, 401);
    assert.equal(none.headers.get("www-authenticate"), "ApiKey");
    const wrong = await del(id, { "x-api-key": secret.slice(0, -1) + "!" });
    assert.equal(wrong.status, 401);
    const longer = await del(id, { "x-api-key": secret + "x" });
    assert.equal(longer.status, 401, "a key that starts like the secret is still wrong");
    assert.equal((await fetch(`${worker.base}/orders/${id}`, { signal: AbortSignal.timeout(30000) })).status, 200, "nothing was deleted by the rejected requests");
    const ok = await del(id, { "x-api-key": secret });
    assert.equal(ok.status, 204);
    assert.equal((await fetch(`${worker.base}/orders/${id}`, { signal: AbortSignal.timeout(30000) })).status, 404, "deleted");
    assert.equal((await del(id, { "x-api-key": secret })).status, 404, "an authorised request for an unknown id is a 404");
    const deadline = Date.now() + 10000;
    while (!/Admin delete of order/.test(worker.log()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.match(worker.log(), /Rejected DELETE \/orders\/\d+: the API key does not match \[redacted\]/, "the logger shows the redacted marker for a rejected request");
    assert.match(worker.log(), /Admin delete of order \d+ authorised with \[redacted\]/);
    const leaks = findLeaks(secret, {
      paths: [join(dir, "cloudflare.dotnet.ts"), join(dir, "bin/worker.reports"), join(dir, "bin/worker/dotnet/stage-manifest.json"), join(dir, "obj/Release/net11.0/generated")],
      texts: { "worker log": worker.log(), "401 body": await none.clone().text(), "wrong-key body": await wrong.text() },
    });
    assert.deepEqual(leaks.found, []);
    assert.ok(leaks.checked > 5, `only ${leaks.checked} targets checked`);
    const fragment = readFileSync(join(dir, "cloudflare.dotnet.ts"), "utf8");
    assert.match(fragment, /API_TOKEN: bindings\.secret\(\)/, "the fragment declares the secret without a value");
  });

  test("a large result goes through the typed-column path (more than 32 rows)", { timeout: 60000 }, async () => {
    const r = await fetch(`${worker.base}/orders`, { signal: AbortSignal.timeout(30000) });
    const rows = await r.json();
    assert.ok(rows.length > 32, `rows: ${rows.length}`);
    assert.ok(rows.some((/** @type {any} */ o) => o.note === null) && rows.some((/** @type {any} */ o) => typeof o.note === "string"));
  });
});

// WT-ORDERS-FLOW: the reference app end to end under `cf dev` (HTTP + D1 + the per-customer Durable Object + OrderWorkflow + the order-events queue). Runs after the parity script (the
// ids come from the Location header, so the orders of the other tests do not matter).
describe("WT-ORDERS-FLOW", () => {
  const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
  const api = (/** @type {string} */ path, /** @type {RequestInit} */ init = {}) => fetch(worker.base + path, { ...init, signal: AbortSignal.timeout(30000) });
  const place = async (/** @type {string} */ customer, cents = 1250, extra = {}) => {
    const r = await api("/orders", { method: "POST", body: JSON.stringify({ customer, amountCents: cents, note: null, ...extra }), headers: { "content-type": "application/json" } });
    assert.equal(r.status, 201, await r.clone().text());
    const id = Number(/\/orders\/(\d+)/.exec(r.headers.get("location") ?? "")?.[1]);
    return { id, sequence: Number(r.headers.get("x-order-sequence")), instance: r.headers.get("x-workflow-instance"), body: await r.json() };
  };
  /** Polls the status route until the predicate holds (monotonic deadline: a machine sleep does not count). On a miss the failure carries the host's lock and park summary and the log tail. @param {number} id @param {(s: any) => boolean} predicate */
  async function until(id, predicate, ms = 60000) {
    const limit = deadline(ms);
    let last;
    while (!limit.expired()) {
      const r = await api(`/orders/${id}/status`);
      if (r.status === 200) {
        last = await r.json();
        if (predicate(last)) return last;
      }
      await sleep(200);
    }
    assert.fail(`order ${id} did not reach the state in ${ms} ms; last: ${JSON.stringify(last)}\n${await diagnostics(worker, [`/orders/${id}/status`])}`);
  }

  test("place, charge, record 'placed' from the queue, ship, complete: the status shows every step", { timeout: 120000 }, async () => {
    const a = await place("Ada");
    assert.deepEqual(a.body, { id: a.id, currency: "EUR" });
    assert.equal(a.instance, `order-${a.id}`);
    const waiting = await until(a.id, (s) => s.status === "charged" && s.workflowState === "Running" && s.events.includes("placed"));
    assert.ok(waiting.events.includes("status:reserved"));
    const ship = await api(`/orders/${a.id}/ship?carrier=dhl`, { method: "POST" });
    assert.equal(ship.status, 202);
    const done = await until(a.id, (s) => s.status === "completed" && s.workflowState === "Complete");
    assert.equal(done.detail, "dhl");
    for (const kind of ["placed", "status:reserved", "status:charged", "status:completed"]) assert.ok(done.events.includes(kind), `${kind} in ${JSON.stringify(done.events)}`);
    console.log(`WT-ORDERS-FLOW: order ${a.id} events ${JSON.stringify(done.events)}`);
  });

  test("the per-customer Durable Object numbers each customer's orders separately", { timeout: 60000 }, async () => {
    const name = `Seq-${Date.now().toString(36)}`;
    const first = await place(name);
    const second = await place(name);
    const other = await place(`${name}-other`);
    assert.deepEqual([first.sequence, second.sequence, other.sequence], [1, 2, 1]);
  });

  test("a declined first charge is retried by the step's policy", { timeout: 120000 }, async () => {
    const o = await place("Flaky Ltd");
    const s = await until(o.id, (x) => x.status === "charged");
    assert.equal(s.detail, "attempt 2");
  });

  test("a charge over the limit ends payment-failed", { timeout: 120000 }, async () => {
    const o = await place("Rich", 2_000_000);
    const s = await until(o.id, (x) => x.status === "payment-failed" && x.workflowState === "Complete");
    assert.match(s.detail, /over the card limit/);
  });

  test("an order that is not shipped in time ends shipping-timeout", { timeout: 120000 }, async () => {
    const o = await place("Slow", 100, { shipWithinSeconds: 2 });
    const s = await until(o.id, (x) => x.status === "shipping-timeout" && x.workflowState === "Complete", 90000);
    assert.match(s.detail, /not shipped within 2 s/);
  });

  test("shipping or reading the status of an unknown order is 404", { timeout: 60000 }, async () => {
    assert.equal((await api("/orders/987654/ship", { method: "POST" })).status, 404);
    assert.equal((await api("/orders/987654/status")).status, 404);
  });
});
