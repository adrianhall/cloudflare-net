// @ts-check
// GUARDED TEST-HOOK MODULE (DEC-75): never shipped. A build with CloudflareTestHooks=true copies this file into the Worker folder and
// generates worker.mjs to route /__cfw/* requests here; verify-stamp (the npm predeploy check) refuses a folder that contains it, and
// stage-manifest.json records `testHooks: true`. The workerd tests use it to read the host's lock summary and, in a dedicated negative
// run, to switch the call lock off.
//   GET  /__cfw/lock-summary[?reset=1]   the lock summary (queue depth peak, acquisitions, FIFO violations, concurrency peak)
//   POST /__cfw/lock?disable=1|0         disable or enable the per-isolate lock (negative control)
import { lockSummary, resetPeaks, testHooks } from "./host.mjs";

/**
 * @param {Request} request
 * @returns {Response | null} a response for a hook route, or null for every other request
 */
export function testFetch(request) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/__cfw/")) return null;
  if (url.pathname === "/__cfw/lock-summary") {
    const summary = lockSummary();
    if (url.searchParams.get("reset") === "1") resetPeaks();
    return Response.json(summary);
  }
  if (url.pathname === "/__cfw/lock" && request.method === "POST") {
    testHooks.disableLock = url.searchParams.get("disable") === "1";
    return Response.json({ disableLock: testHooks.disableLock });
  }
  return new Response("unknown test hook", { status: 404 });
}
