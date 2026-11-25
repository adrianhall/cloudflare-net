// Allocation workloads shared by the local and deployed drivers. Each workload is a list of sequential requests
// (never concurrent: S10). `drive(get, workload)` returns per-request samples of linear memory and managed heap.
import { MiB } from "./lib.mjs";

const alloc = (kind, n, size, retain, bucket) => `/alloc?kind=${kind}&n=${n}&size=${size}&retain=${retain ? 1 : 0}&bucket=${bucket}`;

/** Named workloads; `reqs` is evaluated lazily so parameters can be scaled. */
export const WORKLOADS = {
  // 1 MiB step-like outputs, transient: the S9 "repeated 1 MiB ops" case (60 requests, one operation each)
  step60: () => Array.from({ length: 60 }, () => alloc("step", 1, MiB, false, "w")),
  // 100-row D1-like results, transient, 20 per request, 100 requests (2000 results)
  d1: () => Array.from({ length: 100 }, () => alloc("d1", 20, 0, false, "w")),
  // many small objects, transient: 100 requests x 20k chains of 10 objects
  small: () => Array.from({ length: 100 }, () => alloc("small", 20000, 10, false, "w")),
  // a few large objects, transient: 100 requests x 8 x 1 MiB
  large: () => Array.from({ length: 100 }, () => alloc("large", 8, MiB, false, "w")),
  // retained small objects: 10 requests x 100k chains of 10 (about 100 MB of objects if all kept; capped by `mb`)
  smallRetained: (mbTarget = 30) => Array.from({ length: Math.max(1, Math.round(mbTarget / 3)) }, () => alloc("small", 10000, 10, true, "w")),
  // retained large arrays: `mbTarget` MiB kept
  largeRetained: (mbTarget = 32) => Array.from({ length: Math.max(1, mbTarget / 4) }, () => alloc("large", 4, MiB, true, "w")),
  // 20 MiB of retained small objects (a loaded application model), then 60 transient 1 MiB steps on top
  liveChurn: () => [...Array.from({ length: 7 }, () => alloc("small", 10000, 10, true, "base")), ...Array.from({ length: 60 }, () => alloc("step", 1, MiB, false, "w"))],
  // retained base of 20 MiB (parsed step results kept) plus 60 transient 1 MiB steps on top: an "Orders-like" request mix
  mixed: () => [...Array.from({ length: 5 }, () => alloc("step", 1, MiB, true, "base")), ...Array.from({ length: 60 }, () => alloc("step", 1, MiB, false, "w"))],
};

const mbOf = (b) => Math.round((b / MiB) * 10) / 10;

/** Runs a workload; `stats()` is fetched at the end. Returns {samples:[{linear, heap?, gc:[..]}], peakLinearMB, failures, last}. */
export async function drive(get, requests, { sampleEvery = 1, after = null } = {}) {
  const samples = [];
  let failures = 0;
  let firstFailure = null;
  let isolates = new Set();
  for (let i = 0; i < requests.length; i++) {
    const r = await get(requests[i]);
    if (after && requests[i].includes("kind=step") && !requests[i].includes("retain=1")) await get(after); // e.g. "/collect": explicit GC after each transient operation
    if (r.status !== 200) {
      failures++;
      firstFailure ??= { index: i, status: r.status, text: (r.text ?? "").slice(0, 300) };
      continue;
    }
    isolates.add(r.json.isolateId);
    if (i % sampleEvery === 0 || i === requests.length - 1) {
      samples.push({ i, linearMB: mbOf(r.json.linearBytes), heapMB: mbOf(r.json.heapAfter ?? 0), gc: [r.json.gc0, r.json.gc1, r.json.gc2], err: r.json.errorType || undefined });
    }
  }
  const st = await get("/stats");
  const m = st.json?.managed;
  return {
    requests: requests.length,
    failures,
    firstFailure,
    isolates: [...isolates],
    peakLinearMB: Math.max(0, ...samples.map((s) => s.linearMB)),
    endLinearMB: st.json ? mbOf(st.json.linearBytes) : null,
    endManagedMB: m ? mbOf(m.managedHeapBytes) : null,
    gcTotals: m ? [m.gc0, m.gc1, m.gc2] : null,
    allocTotalMB: m ? mbOf(m.allocThread) : null,
    gcMemoryInfo: m?.gcMemoryInfo,
    samples: samples.filter((_, j) => j % Math.ceil(samples.length / 12) === 0 || j === samples.length - 1),
  };
}

/**
 * Retains `chunkMB` MiB of 1 MiB arrays per request until a request fails (managed OOM in the JSON, a non-200, or a
 * dead connection) or `maxMB` is reached. Returns the progression and what happened to follow-up requests.
 * kind "large" = a few large arrays; kind "small" = many small objects (chunk = 100k chains of 5 objects ~ 14 MiB).
 */
export async function fill(get, { chunkMB = 4, maxMB = 300, kind = "large", afterChecks = true } = {}) {
  const steps = [];
  let stop = null;
  const q = kind === "large" ? alloc("large", chunkMB, MiB, true, "fill") : kind === "step" ? alloc("step", 1, MiB, true, "fill") : alloc("small", 20000, 5, true, "fill");
  const expected = kind === "large" ? chunkMB : kind === "step" ? 1 : 20000;
  let heapMB = 0;
  while (heapMB < maxMB) {
    const r = await get(q);
    if (r.status !== 200) { stop = { atManagedMB: heapMB, status: r.status, text: (r.text ?? "").slice(0, 400) }; break; }
    heapMB = mbOf(r.json.heapAfter);
    steps.push({ managedMB: heapMB, linearMB: mbOf(r.json.linearBytes), done: r.json.done, isolate: r.json.isolateId, err: r.json.errorType || undefined, errMsg: r.json.error || undefined });
    if (r.json.errorType) { stop = { atManagedMB: heapMB, managedError: r.json.errorType, message: r.json.error, doneOfRequested: `${r.json.done}/${expected}` }; break; }
  }
  const after = [];
  if (afterChecks && stop) {
    for (const p of ["/stats", "/release?bucket=fill", "/collect", alloc("large", 1, MiB, false, "x"), "/stats", "/hostlog"]) {
      const r = await get(p);
      after.push({ path: p.split("?")[0], status: r.status, isolate: r.json?.isolateId, linearMB: r.json?.linearBytes ? mbOf(r.json.linearBytes) : undefined, heapMB: r.json?.managed ? mbOf(r.json.managed.managedHeapBytes) : r.json?.heapAfter !== undefined ? mbOf(r.json.heapAfter) : undefined, err: r.json?.errorType || undefined, text: r.json ? undefined : (r.text ?? "").slice(0, 300), head: r.json?.consoleHead?.map((l) => l.slice(0, 300)) });
    }
  }
  return { steps: steps.filter((_, i) => i % Math.ceil(steps.length / 25) === 0 || i >= steps.length - 2), stop, after, lastManagedMB: steps.at(-1)?.managedMB, lastLinearMB: steps.at(-1)?.linearMB, requests: steps.length };
}
