// WT-ORDERS-QUEUE: the queue of the Orders sample under another deployed name. CFW_QUEUE_ORDER_EVENTS renames the queue in the generated fragment (binding and consumer trigger); the
// Worker host maps the deployed name back to the declared one (CFW_QUEUES), so the consumer of "order-events" still receives the messages. The e2e Orders leg relies on this to use a
// per-run queue name in a shared account.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runCommand } from "../../eng/lib/proc.mjs";
import { capWorkerd, deadline, diagnostics, ensurePublished, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Orders");
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b";
const devVars = join(dir, ".dev.vars");

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker);

before(async () => {
  rmSync(join(dir, ".cloudflare/state"), { recursive: true, force: true });
  await ensurePublished(dir);
  writeFileSync(devVars, "API_TOKEN=queue-test-throwaway-0123456789\n", { mode: 0o600 });
  worker = await startWorkerd(dir, { env: { CFW_QUEUE_ORDER_EVENTS: "renamed-order-events" } });
  const r = await runCommand(join(dir, "node_modules/.bin/cf"), ["d1", "migrations", "apply", LOCAL_D1_ID, "--local", "--dir", "Migrations"], { cwd: dir, timeoutMs: 120000 });
  if (r.code !== 0) throw new Error(`migrations failed:\n${r.output.slice(-1500)}`);
}, { timeout: 900000 });
after(() => {
  worker?.stop();
  rmSync(devVars, { force: true });
});

describe("WT-ORDERS-QUEUE", () => {
  test("a renamed queue still reaches the consumer declared as order-events", { timeout: 120000 }, async () => {
    const r = await fetch(`${worker.base}/orders`, { method: "POST", body: JSON.stringify({ customer: "Renamed", amountCents: 100, note: null }), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30000) });
    assert.equal(r.status, 201, await r.clone().text());
    const id = Number(/\/orders\/(\d+)/.exec(r.headers.get("location") ?? "")?.[1]);
    const limit = deadline(60000);
    let last;
    while (!limit.expired()) {
      const s = await fetch(`${worker.base}/orders/${id}/status`, { signal: AbortSignal.timeout(20000) });
      last = s.status === 200 ? await s.json() : undefined;
      if (last?.events?.includes("placed")) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(last?.events?.includes("placed"), `the consumer never recorded "placed": ${JSON.stringify(last)}\n${await diagnostics(worker, [`/orders/${id}/status`])}`);
    assert.match(worker.log(), /QUEUE renamed-order-events/, "cf dev delivered the batch under the deployed name");
    assert.doesNotMatch(worker.log(), /no consumer for queue/);
  });
});
