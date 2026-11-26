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

/** @typedef {{ waitUntil(p: Promise<unknown>): void }} CtxLike */
/** @typedef {{ kind: string, func: Function, due: number, fake: boolean, state: { rescued: boolean } }} MonoEntry */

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
  installSchedulerHook(api.Module);
  const assemblyExports = await api.getAssemblyExports("Cloudflare.Workers");
  await api.runMain();
  console.log(JSON.stringify({ cfw: "started", build: buildInfo.sha, aot: config.aot }));
  return { api, exports: assemblyExports.Cloudflare.Workers.Internal.Entry };
}

// ---- scheduler fallback (DEC-69) ----
/** Mono's pending timeouts, by handle. Cancelled ones (their request context ended) never fire and are rescued by hand. */
/** @type {Map<unknown, MonoEntry>} */
const monoEntries = new Map();
let lastMonoActivity = 0;
let fakeHandles = 0;
/** @type {((e: MonoEntry) => void) | null} */
let fireFake = null;
/** @type {((e: MonoEntry) => void) | null} */
let fireRescuedReal = null;

/** The exact refusal workerd gives for a timer armed outside any request context. Anything else is not ours to swallow. */
const GLOBAL_SCOPE_REFUSAL = "Disallowed operation called within global scope";
/** @param {any} err */
const isGlobalScopeRefusal = (err) => err instanceof Error && typeof err.message === "string" && err.message.startsWith(GLOBAL_SCOPE_REFUSAL);
/** @param {any} e */
const isExitStatus = (e) => e?.name === "ExitStatus";

/** @param {any} Module */
function installSchedulerHook(Module) {
  if (typeof Module.safeSetTimeout !== "function") throw new Error("CFW2011-class failure: Module.safeSetTimeout missing (runtime layout changed)");
  for (const name of ["runtimeKeepalivePush", "runtimeKeepalivePop", "maybeExit"]) {
    if (typeof Module[name] !== "function") throw new Error(`CFW2011-class failure: the runtime glue does not export Module.${name} (assertion A7-A9)`);
  }
  const origSet = Module.safeSetTimeout.bind(Module);
  const kaPush = Module.runtimeKeepalivePush.bind(Module);
  const kaPop = Module.runtimeKeepalivePop.bind(Module);
  const maybeExit = Module.maybeExit.bind(Module);
  const origClear = globalThis.clearTimeout.bind(globalThis);

  /**
   * What the glue's callUserCallback does, for callbacks the host fires itself: run, treat ExitStatus / "unwind" as handled,
   * rethrow anything else, then maybeExit(). A thrown ExitStatus is logged: the runtime exited while a fallback ran (DEC-68).
   * @param {() => unknown} fn
   * @param {string} what
   */
  const callUserCallbackLike = (fn, what) => {
    try {
      return fn();
    } catch (e) {
      if (isExitStatus(e) || e === "unwind") {
        if (isExitStatus(e)) console.error(JSON.stringify({ cfw: "exit-status-from-fallback", what, status: /** @type {any} */ (e).status, isolate: isolateId() }));
        return;
      }
      throw e;
    } finally {
      try {
        maybeExit();
      } catch {
        // the glue swallows this too
      }
    }
  };
  fireFake = (e) => {
    lastMonoActivity = performance.now();
    kaPop(); // the +1 the glue made before its setTimeout threw is released now, as the glue releases it at a real fire
    callUserCallbackLike(() => e.func(), "fake-fire");
  };
  fireRescuedReal = (e) => {
    e.state.rescued = true; // the cancelled real timeout will not fire; if it was merely late it must not pop a second time
    kaPop();
    callUserCallbackLike(() => e.func(), "rescued-real");
  };

  globalThis.clearTimeout = (h) => {
    if (monoEntries.delete(h)) lastMonoActivity = performance.now();
    return origClear(h);
  };

  /**
   * @param {Function} func
   * @param {number} ms
   */
  Module.safeSetTimeout = (func, ms) => {
    // The timer callback is a named function of dotnet.runtime.js (assertion A1); the background job is a minified local.
    const kind = func.name === "mono_wasm_schedule_timer_tick" ? "timer" : "bg";
    lastMonoActivity = performance.now();
    /** @type {unknown} */
    let handle;
    let fake = false;
    const state = { rescued: false };
    const onFire = () => {
      if (state.rescued) {
        // The host already ran this callback (it looked cancelled) and popped for it; the glue popped again just before calling us.
        kaPush();
        return;
      }
      lastMonoActivity = performance.now();
      monoEntries.delete(handle);
      func();
    };
    try {
      handle = origSet(onFire, ms);
    } catch (err) {
      if (!isGlobalScopeRefusal(err)) {
        kaPop(); // release the push the glue made before its setTimeout threw, let the error through unchanged
        throw err;
      }
      // A timeout armed from a continuation that belongs to no request: workerd refuses it, Mono thinks it scheduled one. The glue's +1
      // stays as the keepalive of this pending (fake) entry until it fires or Mono clears it.
      handle = `cfwfake${++fakeHandles}`;
      fake = true;
    }
    monoEntries.set(handle, { kind, func, due: performance.now() + ms, fake, state });
    return handle;
  };
}

/**
 * Mono timeouts that workerd cancelled never fire and never clear: Mono's "already scheduled" state then stays set and every later
 * async continuation hangs. An overdue entry is therefore run by hand from the current (live) context; a fake entry when it is due.
 */
function rescueOverdue() {
  const now = performance.now();
  for (const [h, e] of monoEntries) {
    if (now - e.due < (e.fake ? 0 : GAP.overdueMs)) continue;
    monoEntries.delete(h);
    lockState.rescues++;
    try {
      if (e.fake) fireFake?.(e);
      else fireRescuedReal?.(e);
    } catch {
      // a failing Mono callback is the managed call's problem, not the lock's
    }
  }
}

/** Idle-aware linger (DEC-65): at least one macrotask, then until no Mono entry is pending, at most 200 turns. */
async function lingerUntilIdle() {
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    rescueOverdue();
    if (monoEntries.size === 0) return;
  }
}

// ---- per-isolate FIFO call lock (mutexfifo, DEC-69) ----
/**
 * @typedef {{ id: string, n: number, t0: number, seen: number, lastPoll: number, hbHolder: Holder | null, hbSeen: number, silentMs: number, gone: boolean, dropped: boolean }} Ticket
 * @typedef {{ id: string, since: number, seen: number, orphan: boolean, done: boolean }} Holder
 */
/** @type {{ held: Holder | null, queue: Ticket[], seq: number, suspect: { reason: string } | null, dead: boolean, recycled: boolean, rescues: number, lockTimeouts: number, holdTimeouts: number, orphans: number }} */
const lockState = { held: null, queue: [], seq: 0, suspect: null, dead: false, recycled: false, rescues: 0, lockTimeouts: 0, holdTimeouts: 0, orphans: 0 };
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
      if (h && h.orphan && monoEntries.size === 0 && now - lastMonoActivity > GAP.drainGraceMs) {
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
    try {
      await acquire(id, signal);
    } catch (e) {
      needRecycle = !!lockState.suspect;
      throw e;
    }
    /** @type {Promise<T>} */
    let p;
    try {
      p = Promise.resolve(call(rt.exports));
    } catch (e) {
      releaseLock(id);
      throw e;
    }
    startHeartbeat(/** @type {Holder} */ (lockState.held));
    p.then(() => releaseLock(id), () => releaseLock(id)); // fast path; if the request was cancelled this never runs (the orphan rule covers it)
    try {
      return await p;
    } finally {
      releaseLock(id);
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
  return { build: buildInfo.sha, state: runtimeState(), rescues: lockState.rescues, lockTimeouts: lockState.lockTimeouts, holdTimeouts: lockState.holdTimeouts, orphans: lockState.orphans, queued: lockState.queue.length };
}
