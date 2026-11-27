// @ts-check
// GUARDED TEST-HOOK MODULE (DEC-75): never shipped. A build with CloudflareTestHooks=true copies this file into the Worker folder and
// generates worker.mjs to route /__cfw/* requests here; verify-stamp (the npm predeploy check) refuses a folder that contains it, and
// stage-manifest.json records `testHooks: true`. The workerd tests use it to read the host's lock summary and, in a dedicated negative
// run, to switch the call lock off.
//   GET  /__cfw/lock-summary[?reset=1]   the lock summary (queue depth peak, acquisitions, FIFO violations, concurrency peak)
//   POST /__cfw/lock?disable=1|0         disable or enable the per-isolate lock (negative control)
//   POST /__cfw/lending?disable=1|0      disable or enable DEC-73 lock lending (negative control of WT-ASYNC-NEST)
//   POST /__cfw/lock-timeout?ms=N        shorten the lock timeout (0 restores the configured one)
//   POST /__cfw/hold-timeout?ms=N        shorten the hold timeout (0 restores the configured one)
//   GET  /__cfw/holder                   the current lock holder's id and the isolate id (never the nonce)
//   POST /__cfw/forge?kind=fetch|rpc&name=N&parent=T[&binding=COUNTERS]   call a Durable Object with a forged lending tag (header or {$cfw}) and report how long it took
//   POST /__cfw/suspect?set=1|0         mark the runtime suspect or clear the mark (a parked workflow run must not resume in a suspect runtime)
//   POST /__cfw/park-cap?ms=N            shorten the cap on a park of an outbound call (0 restores the configured one)
import { lockSummary, resetPeaks, testHolder, testHooks, testSetSuspect } from "./host.mjs";

/**
 * @param {Request} request
 * @param {any} env
 * @returns {Response | Promise<Response> | null} a response for a hook route, or null for every other request
 */
export function testFetch(request, env) {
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
  if (url.pathname === "/__cfw/lending" && request.method === "POST") {
    testHooks.disableLending = url.searchParams.get("disable") === "1";
    return Response.json({ disableLending: testHooks.disableLending });
  }
  if (url.pathname === "/__cfw/lock-timeout" && request.method === "POST") {
    testHooks.lockTimeoutMs = Number(url.searchParams.get("ms") ?? 0);
    return Response.json({ lockTimeoutMs: testHooks.lockTimeoutMs });
  }
  if (url.pathname === "/__cfw/hold-timeout" && request.method === "POST") {
    testHooks.holdTimeoutMs = Number(url.searchParams.get("ms") ?? 0);
    return Response.json({ holdTimeoutMs: testHooks.holdTimeoutMs });
  }
  if (url.pathname === "/__cfw/suspect" && request.method === "POST") {
    testSetSuspect(url.searchParams.get("set") === "1");
    return Response.json({ suspect: url.searchParams.get("set") === "1" });
  }
  if (url.pathname === "/__cfw/holder") return Response.json(testHolder());
  if (url.pathname === "/__cfw/forge" && request.method === "POST") return forge(url, env);
  if (url.pathname === "/__cfw/park-cap" && request.method === "POST") {
    testHooks.outboundParkCapMs = Number(url.searchParams.get("ms") ?? 0);
    return Response.json({ outboundParkCapMs: testHooks.outboundParkCapMs });
  }
  return new Response("unknown test hook", { status: 404 });
}

/**
 * Calls a Durable Object the way a hostile caller would: the real DO entries (doFetch, doRpc), with a lending tag the host never issued. The caller's own call
 * goes through run(), so the answer shows whether the forged tag was lent the lock (it comes back at once) or queued behind the parked holder (it does not).
 * @param {URL} url
 * @param {any} env
 */
async function forge(url, env) {
  const q = url.searchParams;
  const stub = env[q.get("binding") ?? "COUNTERS"].get(env[q.get("binding") ?? "COUNTERS"].idFromName(q.get("name") ?? "forge"));
  const parent = q.get("parent") ?? "";
  const started = Date.now();
  let seen;
  if (q.get("kind") === "fetch") {
    const response = await stub.fetch(new Request("https://do/counter/x/parent", { headers: { "x-cfw-parent": parent } }));
    seen = await response.text();
  } else {
    seen = await stub.incrementAsync(1, { $cfw: parent });
  }
  return Response.json({ kind: q.get("kind"), ms: Date.now() - started, seen });
}
