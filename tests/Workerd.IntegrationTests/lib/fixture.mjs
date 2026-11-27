// Workerd fixture: makes sure the sample is published, starts `cf dev` on a random port and an upstream HTTP server for fetch routes.
// Every process runs in its own process group and is killed by PID; every wait has a hard timeout.
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { after as suiteAfter, afterEach, beforeEach } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, startProcess } from "../../../eng/lib/proc.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const repoRoot = join(here, "../../..");
export const sampleDir = process.env.CFW_SAMPLE_DIR ?? join(repoRoot, "samples/HelloWorker");

/** @returns {Promise<number>} a free TCP port */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });
}

/**
 * Publishes the sample with the guarded test hooks (CloudflareTestHooks=true: lock summary, lock-off) unless a hooks build is already in
 * place. Set CFW_FORCE_PUBLISH=1 to always publish. A hooks build must never be deployed (verify-stamp refuses it, CFW2014).
 */
export async function ensurePublished(dir = sampleDir) {
  if (existsSync(join(dir, "node_modules/.bin/cf")) === false) {
    const npm = await runCommand("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: dir, timeoutMs: 300000 });
    if (npm.code !== 0) throw new Error(`npm install failed:\n${npm.output.slice(-2000)}`);
  }
  const manifestFile = join(dir, "bin/worker/dotnet/stage-manifest.json");
  const hasHooks = existsSync(manifestFile) && JSON.parse(readFileSync(manifestFile, "utf8")).testHooks === true;
  if (process.env.CFW_FORCE_PUBLISH === "1" || !hasHooks) {
    const r = await runCommand("dotnet", ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], { cwd: dir, timeoutMs: 600000 });
    if (r.code !== 0 || r.timedOut) throw new Error(`dotnet publish failed (timedOut=${r.timedOut}):\n${r.output.slice(-3000)}`);
  }
}

/**
 * Hard caps for a suite that owns one `cf dev`: a per-test cap and a suite cap. When either is reached the whole `cf dev` process tree is killed BY PID (so a hanging request
 * fails at once instead of hanging the run) and the reason is printed. Timers are monotonic: a machine sleep pauses them like it pauses the test runner. Call it at the top
 * level of the test file; `getWorker` returns the started worker (or undefined before it is up).
 * @param {() => { stop: () => void, pid?: number } | undefined} getWorker
 * @param {{ perTestMs?: number, suiteMs?: number }} [caps] the per-test cap (default 120 s, and it fires 5 s after the test's own `timeout`, which should be at most the cap) and the suite cap (default 15 min, counted from the first test)
 */
export function capWorkerd(getWorker, { perTestMs = 120000, suiteMs = 15 * 60000 } = {}) {
  /** @type {NodeJS.Timeout | undefined} */
  let testTimer;
  /** @type {NodeJS.Timeout | undefined} */
  let suiteTimer;
  const kill = (/** @type {string} */ why) => {
    const w = getWorker();
    console.error(`workerd cap reached (${why}): killing the cf dev process tree of pid ${w?.pid}`);
    w?.stop();
  };
  beforeEach(() => {
    suiteTimer ??= setTimeout(() => kill(`suite cap ${suiteMs} ms`), suiteMs);
    testTimer = setTimeout(() => kill(`test cap ${perTestMs} ms`), perTestMs + 5000);
  });
  afterEach((t) => {
    clearTimeout(testTimer);
    // A test that hit its own `timeout` leaves its requests hanging: the worker is killed now, so the next tests fail at once instead of queueing behind a wedged `cf dev`.
    const error = /** @type {any} */ (t).error;
    if (error?.failureType === "testTimeoutFailure" || error?.code === "ERR_TEST_FAILURE" && /timed out after/.test(String(error?.message))) kill("a test timed out");
  });
  suiteAfter(() => {
    clearTimeout(testTimer);
    clearTimeout(suiteTimer);
  });
}

/** A deadline on the monotonic clock: it does not jump when the machine sleeps (Date.now does). @param {number} ms */
export function deadline(ms) {
  const end = performance.now() + ms;
  return { expired: () => performance.now() > end, elapsedMs: () => Math.round(performance.now() - (end - ms)) };
}

/**
 * What to know about a worker that does not answer or does not reach a state: the host's lock and park summary (guarded test-hooks build), the current holder, extra routes
 * and the tail of the `cf dev` log. Every request has a short timeout. Never throws.
 * @param {{ base: string, log: () => string }} worker @param {string[]} [extraPaths] GET routes whose answers are included (for example an order's status)
 */
export async function diagnostics(worker, extraPaths = []) {
  const get1 = async (/** @type {string} */ path) => {
    try {
      const r = await fetch(worker.base + path, { signal: AbortSignal.timeout(5000) });
      return `${path}: HTTP ${r.status} ${(await r.text()).slice(0, 600)}`;
    } catch (e) {
      return `${path}: ${String(e)}`;
    }
  };
  const lines = [await get1("/__cfw/lock-summary"), await get1("/__cfw/holder"), ...(await Promise.all(extraPaths.map(get1)))];
  return `${lines.join("\n")}\nworker log tail:\n${worker.log().split("\n").slice(-15).join("\n")}`;
}

/** Starts `cf dev` on a random port. @returns {Promise<{ port: number, base: string, log: () => string, stop: () => void, pid: number | undefined }>} */
export async function startWorkerd(dir = sampleDir, { env } = /** @type {{ env?: Record<string, string> }} */ ({})) {
  const port = await freePort();
  const proc = startProcess(join(dir, "node_modules/.bin/cf"), ["dev", "--", "--port", String(port)], { cwd: dir, env });
  try {
    await proc.waitFor(/Ready on/, 120000);
  } catch (e) {
    proc.stop();
    throw e;
  }
  return { port, base: `http://127.0.0.1:${port}`, log: () => proc.output, stop: () => proc.stop(), pid: proc.pid };
}

/**
 * An upstream HTTP server for the fetch route: GET /x?ms=N answers `up` after N ms.
 * @returns {Promise<{ url: string, close: () => Promise<void>, hits: () => number }>}
 */
export async function startUpstream() {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    const ms = Number(new URL(req.url ?? "/", "http://x").searchParams.get("ms") ?? 0);
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/plain", "x-upstream": "yes" });
      res.end("up");
    }, ms);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => hits,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** GET with a hard timeout. @param {string} url @param {number} [timeoutMs] */
export async function get(url, timeoutMs = 60000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return { status: response.status, headers: response.headers, body: await response.text() };
}

/** The host's lock summary through the guarded test hook; `reset` zeroes the peak counters after reading. @param {string} base @param {boolean} [reset] */
export async function lockSummary(base, reset = false) {
  const r = await get(`${base}/__cfw/lock-summary${reset ? "?reset=1" : ""}`, 15000);
  if (r.status !== 200) throw new Error(`lock summary: HTTP ${r.status} ${r.body.slice(0, 200)}`);
  return JSON.parse(r.body);
}
