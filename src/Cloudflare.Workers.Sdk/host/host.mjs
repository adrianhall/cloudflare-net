// @ts-check
// Cloudflare.Workers host shim (DEC-75, DEC-77): starts the .NET runtime lazily and runs every managed call through run().
// Hand-written ESM, shipped in the SDK package and copied unmodified. It is the shipped surface of spikes/S10/worker/host.mjs:
// per-isolate FIFO call lock (mutexfifo) with heartbeat and live-holder-safe orphan rule, scheduler fallback, idle-aware
// linger, suspect/dead recycle. Not shipped: test hooks, the mode switch, tracing.
//
// Global scope rule (DEC-15, §6.1 rule 4a): no timers, no I/O, no Math.random() and no Date.now() outside a request.
import { dotnet } from "./dotnet/dotnet.js";
import bootConfig from "./dotnet/boot.generated.mjs";
import buildInfo from "./build-info.generated.mjs";
import config from "./host-config.generated.mjs";
import { hostImports } from "./host-imports.mjs";
import { installSchedulerHook, lingerUntilIdle, monoEntries, rescueOverdue, schedState } from "./host-scheduler.mjs";

/** @typedef {{ waitUntil(p: Promise<unknown>): void }} CtxLike */

/** A failure the host maps to an HTTP status and an `X-CFW-Reason` header (503 lock-timeout / runtime-suspect, 500 runtime-dead). */
export class CfwError extends Error {
  /**
   * @param {number} status
   * @param {string} reason
   * @param {string} message
   */
  constructor(status, reason, message) {
    super(`CFW:${reason}: ${message}`);
    this.status = status;
    this.reason = reason;
    this.detail = message;
  }
}

const GAP = { staleMs: 2000, holderStaleMs: 250, drainGraceMs: 60, overdueMs: 250, onTimeMs: 50, heartbeatMs: 5 };

/** @type {{ id: string | undefined, startError: string | undefined, hog: unknown }} */
const isolate = { id: undefined, startError: undefined, hog: undefined };
/** The isolate id is created on first use, inside a request. */
export function isolateId() {
  return (isolate.id ??= Math.random().toString(16).slice(2, 10));
}

// ---- runtime start (Lazy, DEC-15) ----
/** @type {Promise<{ api: any, exports: any }> | undefined} */
let runtimePromise;

/** Returns the memoised runtime; concurrent first requests share one promise, a failed start is retried by the next request. */
export function ensureRuntime() {
  return (runtimePromise ??= start().catch((err) => {
    runtimePromise = undefined;
    isolate.startError = String(err?.message ?? err).slice(0, 200);
    throw err;
  }));
}

async function start() {
  const api = await dotnet
    .withConfig(bootConfig)
    .withDiagnosticTracing(false)
    .withEnvironmentVariable("MONO_GC_PARAMS", `nursery-size=${config.gcNurseryMB}m`)
    .create();
  api.setModuleImports("cfw", hostImports);
  // Before managed code runs (runMain loads the user assembly, whose module initializer registers the dispatcher).
  installSchedulerHook(api.Module, { onExitStatus: (what, status) => console.error(JSON.stringify({ cfw: "exit-status-from-fallback", what, status, isolate: isolateId() })) });
  const assemblyExports = await api.getAssemblyExports("Cloudflare.Workers");
  await api.runMain();
  isolate.startError = undefined; // a successful retry returns runtimeState() to ok
  console.log(JSON.stringify({ level: "info", msg: "dotnet.started", category: "Cloudflare.Workers.Host", props: { aot: config.aot, build: buildInfo.sha } }));
  return { api, exports: assemblyExports.Cloudflare.Workers.Internal.Entry };
}

// ---- per-isolate FIFO call lock (mutexfifo, DEC-69) ----
/**
 * @typedef {{ id: string, n: number, t0: number, seen: number, lastPoll: number, hbHolder: Holder | null, hbSeen: number, silentMs: number, gone: boolean, dropped: boolean }} Ticket
 * @typedef {{ id: string, since: number, seen: number, orphan: boolean, done: boolean }} Holder
 */
/** @type {{ held: Holder | null, queue: Ticket[], seq: number, suspect: { reason: string } | null, dead: boolean, recycled: boolean, lockTimeouts: number, holdTimeouts: number, orphans: number }} */
const lockState = { held: null, queue: [], seq: 0, suspect: null, dead: false, recycled: false, lockTimeouts: 0, holdTimeouts: 0, orphans: 0 };
// Counters the lock summary reports (and the workerd tests assert on): the deepest queue, acquisitions, tickets granted out of order,
// and the number of async managed calls in flight (always <= 1 while the lock is on).
const peaks = { maxQueue: 0, acquisitions: 0, fifoViolations: 0, lastTicket: 0, active: 0, maxActive: 0 };

/*@cfw:test-hooks-start*/
/**
 * Seam for the guarded test-hook module (host-test-hooks.mjs). cfw-stage strips this whole marked region (and its use below) unless the build
 * has CloudflareTestHooks=true; cfw-scan and verify-stamp refuse a non-test folder that still carries a marker (CFW2014).
 */
export const testHooks = { disableLock: false };
/*@cfw:test-hooks-end*/

/** Resets the peak counters (test hooks). */
export function resetPeaks() {
  Object.assign(peaks, { maxQueue: 0, acquisitions: 0, fifoViolations: 0, lastTicket: 0, maxActive: 0 });
}
const sleep1 = () => new Promise((resolve) => setTimeout(resolve, 1));

/** @param {string} reason */
function markSuspect(reason) {
  if (lockState.suspect) return;
  lockState.suspect = { reason };
  lockState.held = null;
  lockState.queue.length = 0;
}

/** @param {Ticket} t */
function removeTicket(t) {
  const i = lockState.queue.indexOf(t);
  if (i >= 0) lockState.queue.splice(i, 1);
}

/**
 * FIFO lock for async managed calls. A waiter polls with setTimeout(1) in its OWN request context (a waiter woken by another request is
 * cancelled first, S10 §4). Only the head of the queue may take the lock. A head that stopped polling is dropped after staleMs; an aborted
 * `signal` drops it at once. The lock is tied to the managed call's promise, not to the request that made it.
 * @param {string} id
 * @param {AbortSignal | undefined} signal
 */
async function acquire(id, signal) {
  const start = performance.now();
  /** @type {Ticket} */
  const ticket = { id, n: ++lockState.seq, t0: start, seen: start, lastPoll: start, hbHolder: null, hbSeen: 0, silentMs: 0, gone: false, dropped: false };
  lockState.queue.push(ticket);
  peaks.maxQueue = Math.max(peaks.maxQueue, lockState.queue.length);
  const onAbort = () => {
    ticket.gone = true;
    removeTicket(ticket);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const now = performance.now();
      if (lockState.suspect) {
        removeTicket(ticket);
        throw new CfwError(503, "runtime-suspect", `the .NET runtime of this isolate is suspect (${lockState.suspect.reason})`);
      }
      ticket.seen = now;
      rescueOverdue();
      while (lockState.queue[0] && lockState.queue[0] !== ticket && (lockState.queue[0].gone || now - lockState.queue[0].seen > GAP.staleMs)) {
        const dead = /** @type {Ticket} */ (lockState.queue.shift());
        dead.dropped = true;
      }
      if (ticket.dropped && !ticket.gone) {
        ticket.dropped = false; // judged stale (a long CPU burst) but alive: back to the tail
        lockState.queue.push(ticket);
      }
      const h = lockState.held;
      const lag = now - ticket.lastPoll; // how late THIS waiter's own poll is: a CPU stall delays every timer, the holder's heartbeat included
      ticket.lastPoll = now;
      if (h) {
        // A holder is an orphan only if its heartbeat stayed silent for holderStaleMs while this waiter's OWN polls were on time. A silence
        // that coincides with late polls is a stall of the whole isolate, not a dead request. A heartbeat that resumes clears the mark.
        if (ticket.hbHolder !== h || ticket.hbSeen !== h.seen) {
          ticket.hbHolder = h;
          ticket.hbSeen = h.seen;
          ticket.silentMs = 0;
          if (h.orphan) h.orphan = false;
        } else if (lag < GAP.onTimeMs) {
          ticket.silentMs += lag;
        }
        if (!h.orphan && ticket.silentMs >= GAP.holderStaleMs) {
          h.orphan = true;
          lockState.orphans++;
        }
      }
      if (h && h.orphan && monoEntries.size === 0 && now - schedState.lastMonoActivity > GAP.drainGraceMs) {
        // Mono has finished as far as the host can tell: the orphan's work is done. (An orphan waiting on a JS promise shows no Mono
        // entries and is released early; DEC-69 limitation.)
        lockState.held = null;
        continue;
      }
      if (lockState.held && now - lockState.held.since > config.holdTimeoutMs) {
        lockState.holdTimeouts++;
        markSuspect(`holder ${lockState.held.id} held the lock longer than ${config.holdTimeoutMs} ms`);
        continue;
      }
      if (!lockState.held && lockState.queue[0] === ticket) {
        lockState.queue.shift();
        lockState.held = { id, since: now, seen: now, orphan: false, done: false };
        peaks.acquisitions++;
        if (ticket.n < peaks.lastTicket) peaks.fifoViolations++;
        peaks.lastTicket = ticket.n;
        return ticket;
      }
      if (now - ticket.t0 > config.lockTimeoutMs) {
        removeTicket(ticket);
        lockState.lockTimeouts++;
        throw new CfwError(503, "lock-timeout", `waited longer than ${config.lockTimeoutMs} ms for the .NET runtime lock`);
      }
      await sleep1();
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** @param {string} id */
function releaseLock(id) {
  if (lockState.held?.id === id) {
    lockState.held.done = true;
    lockState.held = null;
  }
}

/**
 * Runs in the holder's own request context while its managed call is in flight: keeps the context busy (it can never look idle to
 * workerd, whatever Mono arms) and proves liveness. When the context is cancelled the loop stops and waiters see the heartbeat go stale.
 * @param {Holder} holder
 */
function startHeartbeat(holder) {
  const beat = () => {
    if (holder.done || lockState.held !== holder) return;
    const now = performance.now();
    holder.seen = now;
    rescueOverdue();
    if (now - holder.since > config.holdTimeoutMs) return;
    setTimeout(beat, GAP.heartbeatMs);
  };
  setTimeout(beat, GAP.heartbeatMs);
}

/** Ends a suspect or dead isolate: S8's JS-allocation trick (bystander requests on it fail with 1102, the next request gets a fresh isolate). */
async function recycleIsolate() {
  if (lockState.recycled) return;
  lockState.recycled = true;
  const hog = [];
  for (let i = 0; i < 40; i++) hog.push(new Uint8Array(16 * 1024 * 1024).fill(1)); // about 640 MiB of JS memory
  isolate.hog = hog.length;
}

/** @param {any} e */
const isDeadRuntimeError = (e) => /Program terminated with exit\(|Runtime module already loaded/.test(String(e?.message ?? e)) || isExitStatus(e);

/**
 * Runs one managed call. `isAsync` decides (after the runtime is ready) whether the call takes the per-isolate lock; sync calls bypass
 * the lock and the linger. `ctxLike` is the ExecutionContext or DurableObjectState; `signal` is request.signal when there is one.
 * @template T
 * @param {{ id: string, ctxLike?: CtxLike, isAsync: boolean | ((exports: any) => boolean), call: (exports: any) => T | Promise<T>, signal?: AbortSignal }} options
 * @returns {Promise<T>}
 */
export async function run({ id, ctxLike, isAsync, call, signal }) {
  let needRecycle = false;
  let async = false;
  try {
    if (lockState.dead) {
      needRecycle = true;
      throw new CfwError(500, "runtime-dead", "the .NET runtime of this isolate has exited");
    }
    if (lockState.suspect) {
      needRecycle = true;
      throw new CfwError(503, "runtime-suspect", `the .NET runtime of this isolate is suspect (${lockState.suspect.reason})`);
    }
    const rt = await ensureRuntime();
    async = typeof isAsync === "function" ? isAsync(rt.exports) : isAsync;
    if (!async) return await call(rt.exports);
    let locked = true;
    /*@cfw:test-hooks-start*/
    locked = !testHooks.disableLock;
    /*@cfw:test-hooks-end*/
    if (locked) {
      try {
        await acquire(id, signal);
      } catch (e) {
        needRecycle = !!lockState.suspect;
        throw e;
      }
    }
    peaks.maxActive = Math.max(peaks.maxActive, ++peaks.active);
    /** @type {Promise<T>} */
    let p;
    try {
      p = Promise.resolve(call(rt.exports));
    } catch (e) {
      peaks.active--;
      if (locked) releaseLock(id);
      throw e;
    }
    if (locked) {
      startHeartbeat(/** @type {Holder} */ (lockState.held));
      p.then(() => releaseLock(id), () => releaseLock(id)); // fast path; if the request was cancelled this never runs (the orphan rule covers it)
    }
    try {
      return await p;
    } finally {
      peaks.active--;
      if (locked) releaseLock(id);
    }
  } catch (e) {
    if (!(e instanceof CfwError) && isDeadRuntimeError(e)) {
      lockState.dead = true;
      needRecycle = true;
      throw new CfwError(500, "runtime-dead", "the .NET runtime of this isolate has exited");
    }
    throw e;
  } finally {
    // DEC-65/DEC-69: keep the context alive until Mono is idle so zero-delay timeouts fire, in every lingering entry kind.
    if (async) ctxLike?.waitUntil(lingerUntilIdle());
    if (needRecycle) ctxLike?.waitUntil(recycleIsolate());
  }
}

/** Runtime state of this isolate: ok | suspect (a lock holder never completed) | dead (the runtime exited or failed to start). */
export function runtimeState() {
  return lockState.dead || isolate.startError ? "dead" : lockState.suspect ? "suspect" : "ok";
}

/** Compact lock counters and the build stamp, for logs and error details. */
export function lockSummary() {
  return { build: buildInfo.sha, state: runtimeState(), rescues: schedState.rescues, lockTimeouts: lockState.lockTimeouts, holdTimeouts: lockState.holdTimeouts, orphans: lockState.orphans, queued: lockState.queue.length, ...peaks };
}
