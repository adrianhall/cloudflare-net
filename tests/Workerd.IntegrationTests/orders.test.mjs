// WT-D1: the Orders sample under `cf dev` with a local D1 (spec §14.7). Runs the shared parity script
// (tests/Parity/orders-script.json) and compares with the golden file the CoreCLR suite (D1 fake) also checks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runCommand } from "../../eng/lib/proc.mjs";
import { findLeaks } from "../../eng/e2e/lib/leaks.mjs";
import { ensurePublished, repoRoot, startWorkerd } from "./lib/fixture.mjs";

const dir = join(repoRoot, "samples/Orders");
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b"; // pinned in samples/Orders/cloudflare.config.ts
const script = JSON.parse(readFileSync(join(repoRoot, "tests/Parity/orders-script.json"), "utf8")).steps;
const golden = JSON.parse(readFileSync(join(repoRoot, "tests/Parity/orders-script.expected.json"), "utf8"));

/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;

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
  test("the parity script gives the same results as the D1 fake (small JSON frames and large typed columns, batch rollback, int64 boundary)", { timeout: 300000 }, async () => {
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

  test("a [Secret] from .dev.vars is read by the Worker and appears in no log line, manifest, fragment, size report or response", { timeout: 60000 }, async () => {
    const r = await fetch(`${worker.base}/diagnostics/secret`, { signal: AbortSignal.timeout(30000) });
    const body = await r.text();
    assert.equal(r.status, 200, body);
    const expectedChecksum = [...secret].reduce((sum, c) => sum + c.charCodeAt(0), 0);
    assert.deepEqual(JSON.parse(body), { length: secret.length, checksum: expectedChecksum });
    assert.match(worker.log(), /"msg":"Reading the API token \[redacted\]"/, "the logger shows the redacted marker");
    const leaks = findLeaks(secret, {
      paths: [join(dir, "cloudflare.dotnet.ts"), join(dir, "bin/worker.reports"), join(dir, "bin/worker/dotnet/stage-manifest.json"), join(dir, "obj/Release/net11.0/generated")],
      texts: { "worker log": worker.log(), "response body": body },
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
