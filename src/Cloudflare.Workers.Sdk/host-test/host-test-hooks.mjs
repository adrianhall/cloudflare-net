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
//   POST /__cfw/poison?entry=worker|do|step|any   the next managed call of that entry kind (step = a Workflow step body callback) fails like a fatal runtime exit (WT-DEAD-RUNTIME); entry= clears it
//   POST /__cfw/fail-start?n=N           the next N runtime starts fail before .NET is created (the failed-start retry of WT-DEAD-RUNTIME)
//   POST /__cfw/recycle-size?chunks=N    the recycle allocates N x 16 MiB of JS memory instead of 40 (0 restores it; local runs)
//   GET  /__cfw/node-env                 what the loader's environment detection sees: process and process.versions.node (WT-NODECOMPAT)
//   GET  /__cfw/memory[?gc=1]            the runtime's linear memory in bytes (high-water: wasm memory never shrinks), the managed .NET heap (MemoryProbe: GC.GetTotalMemory, GC.GetGCMemoryInfo; gc=1 collects first) and the live handle count (PT-MEM, CT-HANDLES)
//   GET  /__cfw/lock-summary also carries `handles` (the JS handle table) and `linearBytes`
import config from "./host-config.generated.mjs";
import { handleCount } from "./host-imports.mjs";
import { lockSummary, resetPeaks, testHolder, testHooks, testRuntimePromise, testSetSuspect } from "./host.mjs";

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
    return memory(false).then((m) => Response.json({ ...summary, handles: handleCount(), linearBytes: m.linearBytes }));
  }
  if (url.pathname === "/__cfw/memory") return memory(url.searchParams.get("gc") === "1", true).then((m) => Response.json({ ...m, handles: handleCount() }));
  if (url.pathname === "/__cfw/node-env") {
    const p = /** @type {any} */ (globalThis).process;
    return Response.json({ processDefined: typeof p !== "undefined", node: typeof p !== "undefined" ? (p.versions?.node ?? null) : null });
  }
  if (url.pathname === "/__cfw/poison" && request.method === "POST") {
    testHooks.poison = url.searchParams.get("entry") ?? "";
    return Response.json({ poison: testHooks.poison });
  }
  if (url.pathname === "/__cfw/fail-start" && request.method === "POST") {
    testHooks.failStarts = Number(url.searchParams.get("n") ?? 1);
    return Response.json({ failStarts: testHooks.failStarts });
  }
  if (url.pathname === "/__cfw/recycle-size" && request.method === "POST") {
    testHooks.recycleChunks = Number(url.searchParams.get("chunks") ?? 0);
    return Response.json({ recycleChunks: testHooks.recycleChunks });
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

/**
 * The memory of the .NET runtime: the linear memory (the wasm memory buffer; it only grows, so the current size is the high-water mark) and, with `managed`, the managed heap read from
 * inside .NET by the test-hooks-only MemoryProbe (GC.GetTotalMemory and GC.GetGCMemoryInfo). `gc` runs a full collection first. Null figures before the runtime started.
 * @param {boolean} gc @param {boolean} [managed]
 * @returns {Promise<{ started: boolean, linearBytes: number | null, managed?: Record<string, number | boolean | string> | null }>}
 */
async function memory(gc, managed = false) {
  const promise = testRuntimePromise();
  if (!promise) return { started: false, linearBytes: null, ...(managed ? { managed: null } : {}) };
  try {
    const { api } = await promise;
    const m = api.Module ?? {};
    const bytes = m.HEAPU8?.byteLength ?? m.wasmMemory?.buffer?.byteLength ?? m.asm?.memory?.buffer?.byteLength ?? null;
    if (!managed) return { started: true, linearBytes: bytes };
    /** @type {Record<string, number | boolean | string> | null} */
    let heap = null;
    try {
      const exports = await api.getAssemblyExports(/** @type {any} */ (config).assembly);
      heap = JSON.parse(exports.Cloudflare.Workers.TestHooks.MemoryProbe.Snapshot(gc));
    } catch (e) {
      heap = { error: String(e).slice(0, 200) };
    }
    return { started: true, linearBytes: gc ? (m.HEAPU8?.byteLength ?? bytes) : bytes, managed: heap };
  } catch {
    return { started: false, linearBytes: null, ...(managed ? { managed: null } : {}) };
  }
}
