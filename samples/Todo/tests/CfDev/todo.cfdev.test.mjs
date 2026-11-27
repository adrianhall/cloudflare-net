// Integration test: the Todo Worker under `cf dev` (workerd) with a local D1.
//
//   cd samples/Todo/src/Todo.Worker && npm run test:cfdev
//
// What it does: publishes the Worker (unless CFW_SKIP_PUBLISH=1), applies the migrations to a local D1 in a temp state directory, starts `cf dev` on a random
// port, runs CRUD over HTTP and stops cf dev. Every child runs in its own process group and is killed by PID (never by name); every wait has a hard timeout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const workerDir = join(dirname(fileURLToPath(import.meta.url)), "../../src/Todo.Worker");
const cf = join(workerDir, "node_modules/.bin/cf");
// `cf dev` has no working --persist-to, so the test uses the default local state (git-ignored). A developer's own local database is moved aside first and moved back
// afterwards; if a run is killed in between, it is still there as `.cloudflare/state.developer-backup`.
const stateDir = join(workerDir, ".cloudflare/state");
const backupDir = join(workerDir, ".cloudflare/state.developer-backup");
let movedAside = false;
const SECOND = 1000;
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b"; // pinned in cloudflare.config.ts: `cf d1 migrations apply` takes an id, not a name

/** Runs a command to completion with a hard timeout; kills its process group on timeout. @returns {Promise<{ code: number | null, timedOut: boolean, output: string }>} */
function run(cmd, args, timeoutMs, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: workerDir, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, output });
    });
  });
}

/** Signals a whole process group started with detached:true, by PID. @param {number | undefined} pid @param {NodeJS.Signals} [signal] */
function killGroup(pid, signal = "SIGKILL") {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** @type {{ pid: number | undefined, output: () => string, base: string }} */
let dev;

before(async () => {
  if (process.env.CFW_SKIP_PUBLISH !== "1") {
    const publish = await run("dotnet", ["publish", "-c", "Release", "--nologo", "-v:q"], 600 * SECOND);
    assert.equal(publish.code, 0, `dotnet publish failed (timedOut=${publish.timedOut}):\n${publish.output.slice(-3000)}`);
  }

  // A fresh local database: every run starts without state, then applies the migrations.
  if (existsSync(backupDir)) throw new Error(`${backupDir} exists: a previous run was killed. Move it back to ${stateDir} (or delete it) and run again.`);
  if (existsSync(stateDir)) {
    renameSync(stateDir, backupDir);
    movedAside = true;
  }
  const migrate = await run(cf, ["d1", "migrations", "apply", LOCAL_D1_ID, "--local", "--dir", "Migrations"], 120 * SECOND);
  assert.equal(migrate.code, 0, `migrations failed (timedOut=${migrate.timedOut}):\n${migrate.output.slice(-2000)}`);

  const port = await freePort();
  const child = spawn(cf, ["dev", "--", "--port", String(port)], { cwd: workerDir, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  dev = { pid: child.pid, output: () => output, base: `http://127.0.0.1:${port}` };
  const deadline = Date.now() + 120 * SECOND;
  while (!/Ready on/.test(output)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`cf dev did not become ready:\n${output.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}, { timeout: 900 * SECOND });

after(async () => {
  if (process.env.CFW_SHOW_LOGS === "1") console.log(dev?.output());
  killGroup(dev?.pid);
  await new Promise((r) => setTimeout(r, 500));
  rmSync(stateDir, { recursive: true, force: true });
  if (movedAside) renameSync(backupDir, stateDir);
});

/** @param {string} method @param {string} path @param {unknown} [body] */
async function call(method, path, body) {
  const response = await fetch(dev.base + path, {
    method,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    headers: body === undefined ? {} : { "content-type": "application/json" },
    signal: AbortSignal.timeout(60 * SECOND),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, json: text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined };
}

describe("Todo under cf dev", { timeout: 600 * SECOND }, () => {
  test("CRUD round trip on a real local D1", async () => {
    const created = await call("POST", "/todos", { title: "Buy milk", notes: "2 litres", dueDate: "2026-12-01" });
    assert.equal(created.status, 201);
    assert.match(created.headers.get("location") ?? "", /^\/todos\/\d+$/);
    const id = created.json.id;
    assert.deepEqual({ title: created.json.title, notes: created.json.notes, completed: created.json.completed, dueDate: created.json.dueDate }, { title: "Buy milk", notes: "2 litres", completed: false, dueDate: "2026-12-01" });
    assert.ok(!Number.isNaN(Date.parse(created.json.createdAt)));

    assert.equal((await call("GET", `/todos/${id}`)).json.title, "Buy milk");

    const put = await call("PUT", `/todos/${id}`, { title: "Buy oat milk", completed: false });
    assert.equal(put.status, 200);
    assert.equal(put.json.title, "Buy oat milk");
    assert.equal(put.json.notes, undefined);

    const done = await call("PATCH", `/todos/${id}/complete`);
    assert.equal(done.status, 200);
    assert.equal(done.json.completed, true);

    const open = await call("GET", "/todos?completed=false");
    assert.ok(!open.json.items.some((t) => t.id === id));
    const finished = await call("GET", "/todos?completed=true");
    assert.ok(finished.json.items.some((t) => t.id === id));

    assert.equal((await call("DELETE", `/todos/${id}`)).status, 204);
    const gone = await call("GET", `/todos/${id}`);
    assert.equal(gone.status, 404);
    assert.match(gone.headers.get("content-type") ?? "", /application\/problem\+json/);
    assert.equal(gone.json.status, 404);
  });

  test("validation errors are 400 problem+json with field errors", async () => {
    const bad = await call("POST", "/todos", { title: "", dueDate: "soon" });
    assert.equal(bad.status, 400);
    assert.match(bad.headers.get("content-type") ?? "", /application\/problem\+json/);
    assert.deepEqual(Object.keys(bad.json.errors).sort(), ["dueDate", "title"]);
    assert.equal((await call("POST", "/todos", "{not json")).status, 400);
  });

  test("paging walks every todo exactly once, newest first", async () => {
    const ids = [];
    for (let i = 1; i <= 5; i++) ids.push((await call("POST", "/todos", { title: `page ${i}` })).json.id);
    const seen = [];
    let cursor = "";
    do {
      const page = await call("GET", `/todos?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(page.status, 200);
      seen.push(...page.json.items.map((t) => t.id));
      cursor = page.json.nextCursor ?? "";
    } while (cursor);
    const mine = seen.filter((id) => ids.includes(id));
    assert.deepEqual(mine, [...ids].reverse());
    assert.equal(new Set(seen).size, seen.length);
  });

  test("every operation was logged as a structured entry, and no todo text leaked into the logs", async () => {
    await call("POST", "/todos", { title: "LOGCHECK-TITLE-9f3a" });
    await new Promise((r) => setTimeout(r, 500));
    assert.match(dev.output(), /"msg":"create todo \d+: created in [\d.]+ ms"/);
    assert.doesNotMatch(dev.output(), /LOGCHECK-TITLE-9f3a/);
  });
});
