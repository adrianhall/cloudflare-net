// Workerd fixture: makes sure the sample is published, starts `cf dev` on a random port and an upstream HTTP server for fetch routes.
// Every process runs in its own process group and is killed by PID; every wait has a hard timeout.
import { createServer } from "node:http";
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
export async function ensurePublished() {
  if (existsSync(join(sampleDir, "node_modules/.bin/cf")) === false) {
    const npm = await runCommand("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: sampleDir, timeoutMs: 300000 });
    if (npm.code !== 0) throw new Error(`npm install failed:\n${npm.output.slice(-2000)}`);
  }
  const manifestFile = join(sampleDir, "bin/worker/dotnet/stage-manifest.json");
  const hasHooks = existsSync(manifestFile) && JSON.parse(readFileSync(manifestFile, "utf8")).testHooks === true;
  if (process.env.CFW_FORCE_PUBLISH === "1" || !hasHooks) {
    const r = await runCommand("dotnet", ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], { cwd: sampleDir, timeoutMs: 600000 });
    if (r.code !== 0 || r.timedOut) throw new Error(`dotnet publish failed (timedOut=${r.timedOut}):\n${r.output.slice(-3000)}`);
  }
}

/** Starts `cf dev` on a random port. @returns {Promise<{ port: number, base: string, log: () => string, stop: () => void, pid: number | undefined }>} */
export async function startWorkerd() {
  const port = await freePort();
  const proc = startProcess(join(sampleDir, "node_modules/.bin/cf"), ["dev", "--", "--port", String(port)], { cwd: sampleDir });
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
