// S10 host shim: S1/S5 host plus the candidate fixes for overlapping async .NET invocations on one isolate.
// MODE (text binding `MODE`, set by S10_MODE at deploy time) selects the fix; the runtime is started identically in all modes:
//   pump       baseline = DEC-65 only (ctx.waitUntil(setTimeout 0) after the handler). Known to fail K-1 of K overlapping async calls.
//   mutex      candidate 1: one *async* .NET call in flight per isolate; waiters are woken by resolving their promise (handoff).
//   mutexlinger as `mutexpoll`, plus an idle-aware pump: the post-handler linger lasts until Mono has no pending background job.
//   mutex-all  as `mutex`, but sync calls also take the lock.
//   mutexpoll  as `mutex`, but a waiter polls from its own request context (setTimeout 1) instead of being woken by another request.
//   ctx        candidate 2: Mono's single timer/background-job slot is re-implemented so that it is never cancelled by another
//              request, and every in-flight request drives it from a poll loop in its own context (see `installCtxScheduler`).
//   mutexfifo  the hardened candidate 1 (review fix round 1): FIFO ticket queue, in-request polling, lock tied to the managed call's promise (not the request),
//              waiter timeout and holder timeout (503 + X-CFW-Reason), runtime-suspect fail-fast plus isolate recycle (S8 JS-allocation trick),
//              rescue of Mono timeouts that workerd cancelled, idle-aware linger with pruning.
//   mutexfifo-all  as mutexfifo, but sync calls take the lock as well.
//   keepalive  intermediate: Mono's real timers are untouched, but each in-flight async request keeps its own context alive with a poll timer (no driving).
//   gate       Durable Object only: `ctx.blockConcurrencyWhile` around each call (platform-level serialisation). On a stateless Worker it equals `pump`.
// TRACE=1 records every Mono timer/background schedule, clear and fire with the request that owned the context (`trace`).
//
// The patch targets the Emscripten `Module.safeSetTimeout` hook that dotnet.runtime.js calls for both Mono scheduling paths
// (`mono_wasm_schedule_timer` -> single timer slot `va`, `schedule_background_job` -> single flag `Sa`). It is installed from the host after
// `create()`, so no change to S1's staged runtime is needed; every assumption is asserted (DEC-64 style) and a mismatch throws.
import { dotnet } from "./dotnet/dotnet.js";
import bootConfig from "./dotnet/boot.generated.mjs";
import nativeModule from "./dotnet/dotnet.native.wasm";

void nativeModule; // referenced so Wrangler bundles it; the loader finds it through bootConfig

export const isolate = {
  id: Math.random().toString(16).slice(2, 10),
  startedAt: Date.now(),
  mode: "pump",
  requests: 0,
  asyncCalls: 0,
  failedCalls: 0,
};

// ---- trace (root-cause evidence) ----
export const trace = { verbose: false, on: false, seq: 0, events: [], dropped: 0 };
const TRACE_MAX = 4000;
function log(ev, data) {
  if (!trace.on) return;
  if (trace.events.length >= TRACE_MAX) return void trace.dropped++;
  trace.events.push({ n: ++trace.seq, t: Math.round(performance.now() * 10) / 10, ev, ...data });
}
/** The request whose context is current. Set around synchronous managed calls and while a scheduled callback runs. */
let current = "-";
function withCurrent(id, fn) {
  const prev = current;
  current = id;
  try {
    return fn();
  } finally {
    current = prev;
  }
}

// ---- JS functions imported by C# ([JSImport(..., "cfw")]) ----
// In `ctx` mode a JS timer requested by managed code must not be a real setTimeout: managed continuations run in whichever request's
// driver fired them, and a real timer created there is cancelled when that request ends. They go to the shared list drivers fire instead.
const shared = []; // { due, fn }
const jsTimer = (fn, ms) => (ctxMode ? void shared.push({ due: performance.now() + ms, fn }) : void setTimeout(fn, ms));
// `delayIo`: what `hostDelay` (called by C# *after* `await Task.Delay`, i.e. from a managed continuation) does: a timer (default) or a real fetch
// (lock-scope test: is I/O issued from a continuation that runs in another request's context a problem?).
export const hostConfig = { delayIo: "timer", fetchUrl: "https://cloudflare.com/cdn-cgi/trace" };
const hostImports = {
  hostUpper: (s) => s.toUpperCase(),
  hostDelay: (ms) => (hostConfig.delayIo === "fetch" ? fetch(hostConfig.fetchUrl).then((r) => r.text()).then(() => undefined) : new Promise((resolve) => jsTimer(resolve, ms))),
  // ms < 0: a JS promise that never settles (the stuck-holder simulation: C# `CallAsyncImport(-1)` never completes).
  hostDelayValue: (ms, value) => (ms < 0 ? new Promise(() => {}) : new Promise((resolve) => jsTimer(() => resolve(value), ms))),
  hostFetchText: async (url) => (await fetch(url)).text(),
};

let runtimePromise;

/** Returns the memoised .NET runtime API and the exports of the app assembly (Lazy, DEC-15). */
export function ensureRuntime(mode, traceOn) {
  return (runtimePromise ??= start(mode, traceOn).catch((err) => {
    runtimePromise = undefined;
    throw err;
  }));
}

async function start(mode, traceOn) {
  isolate.mode = mode;
  trace.on = traceOn === "1" || traceOn === "2";
  trace.verbose = traceOn === "2";
  const t0 = performance.now();
  const api = await dotnet.withConfig(bootConfig).withDiagnosticTracing(false).create();
  api.setModuleImports("cfw", hostImports);
  const exports = await api.getAssemblyExports(bootConfig.mainAssemblyName);
  installSchedulerHook(api.Module, mode);
  isolate.initMs = Number((performance.now() - t0).toFixed(1));
  return { api, exports };
}

// ---- scheduler hook (all modes install it; only `ctx` changes behaviour, the others just trace) ----
const monoEntries = new Map(); // handle -> { kind, owner } for traced clears
const slots = { timer: null, bg: null };
const lastFunc = { timer: null, bg: null }; // last callbacks Mono asked for, used by the watchdog kick
let kickMs = 0;
let lastKick = 0; // `ctx` mode: the one pending entry of each kind
let nextHandle = 1_000_000_000; // fake handles for `ctx` mode, far from real timer ids
const drivers = new Set();
let ctxMode = false;
let monoModule;
let pollMs = 5;

/**
 * Mono reads the clock through performance.now(). Code that runs outside any request context (promise continuations after a request ended)
 * sees 0 there (observed: trace events with t=0), so Mono's managed timer queue sees time jump backwards and stops arming its timer.
 * The wrapper never returns less than the largest value seen. Asserts that performance.now is replaceable.
 */
function installMonotonicClock() {
  const orig = performance.now.bind(performance);
  let last = 0;
  performance.now = () => (last = Math.max(last, orig()));
  if (performance.now === orig || typeof performance.now() !== "number") throw new Error("S10 scheduler: performance.now could not be wrapped");
}

/**
 * The timer callback is a named (unminified) function of dotnet.runtime.js; the background job is a minified local scheduled with 0.
 * That layout is asserted at BUILD time (scripts/assert-runtime.mjs, DEC-64 style), not here.
 */
function classify(func) {
  return func.name === "mono_wasm_schedule_timer_tick" ? "timer" : "bg";
}

function installSchedulerHook(Module, mode) {
  if (typeof Module.safeSetTimeout !== "function") throw new Error("S10 scheduler: Module.safeSetTimeout missing (runtime layout changed)");
  if (typeof Module.runtimeKeepalivePush !== "function" || typeof Module.runtimeKeepalivePop !== "function") throw new Error("S10 scheduler: runtimeKeepalive hooks missing");
  const origSet = Module.safeSetTimeout.bind(Module);
  const origClear = globalThis.clearTimeout.bind(globalThis);
  ctxMode = mode === "ctx";
  monoModule = Module;
  if (ctxMode) installMonotonicClock();

  globalThis.clearTimeout = (h) => {
    const e = monoEntries.get(h);
    if (e) {
      lastMonoActivity = performance.now();
      monoEntries.delete(h);
      log("clear", { kind: e.kind, by: current, ownerOfCleared: e.owner, cross: e.owner !== current });
    }
    if (ctxMode && typeof h === "number" && h >= 1_000_000_000) {
      for (const kind of ["timer", "bg"]) if (slots[kind]?.handle === h) slots[kind] = null;
      return;
    }
    return origClear(h);
  };

  if (!ctxMode) {
    Module.safeSetTimeout = (func, ms) => {
      const kind = classify(func);
      const owner = current;
      log("sched", { kind, ms, by: owner });
      lastMonoActivity = performance.now();
      const handle = origSet(() => {
        lastMonoActivity = performance.now();
        monoEntries.delete(handle);
        log("fire", { kind, owner, runs: owner, ...(trace.on && kind === "timer" ? { awaiting: awaitingSnapshot() } : {}) });
        withCurrent(owner, func);
      }, ms);
      monoEntries.set(handle, { kind, owner, func, due: performance.now() + ms });
      return handle;
    };
    return;
  }

  // `ctx`: never create a real timer for Mono. Record the request (Mono) wants a callback `ms` from now; request drivers fire it.
  Module.safeSetTimeout = (func, ms) => {
    const kind = classify(func);
    Module.runtimeKeepalivePush();
    const entry = { kind, func, due: performance.now() + ms, owner: current, handle: nextHandle++ };
    slots[kind] = entry;
    lastFunc[kind] = func;
    log("sched", { kind, ms, by: current });
    return entry.handle;
  };
}

/** Fires every due entry of the ctx scheduler from the calling request's context. */
function fireDue(driverId) {
  const now = performance.now();
  for (let i = 0; i < shared.length; i++) {
    if (shared[i].due <= now) {
      const [t] = shared.splice(i--, 1);
      log("fire", { kind: "js", runs: driverId });
      t.fn();
    }
  }
  // Watchdog: lost-wakeup safety net. Re-run Mono's background job / timer callback when nothing is scheduled but a call is still pending.
  if (kickMs > 0 && now - lastKick >= kickMs && !slots.bg && !slots.timer) {
    lastKick = now;
    for (const kind of ["timer", "bg"]) {
      if (!lastFunc[kind]) continue;
      log("kick", { kind, runs: driverId });
      try {
        withCurrent(driverId, lastFunc[kind]);
      } catch (err) {
        log("fire-error", { kind, err: String(err).slice(0, 200) });
      }
    }
  }
  for (const kind of ["timer", "bg"]) {
    const e = slots[kind];
    if (!e || performance.now() < e.due) continue;
    slots[kind] = null;
    log("fire", { kind, owner: e.owner, runs: driverId, cross: e.owner !== driverId });
    monoModule.runtimeKeepalivePop();
    try {
      withCurrent(driverId, e.func);
    } catch (err) {
      log("fire-error", { kind, err: String(err).slice(0, 200) });
    }
  }
}

function nextWaitMs() {
  let wait = pollMs;
  if (!ctxMode) return wait;
  const now = performance.now();
  for (const kind of ["timer", "bg"]) if (slots[kind]) wait = Math.min(wait, Math.max(0, slots[kind].due - now));
  for (const t of shared) wait = Math.min(wait, Math.max(0, t.due - now));
  return wait;
}

/** `ctx` mode: while `promise` is pending, poll from this request's own context and fire due Mono callbacks. */
async function driven(id, promise, fire) {
  const d = { id, stopped: false };
  drivers.add(d);
  let settled = false;
  const done = Promise.resolve(promise).finally(() => {
    settled = true;
  });
  const loop = () =>
    new Promise((resolve) => {
      let steps = 0;
      const step = () => {
        try {
          if (settled) return resolve();
          steps++;
          if (trace.verbose) log("step", { req: id, steps, now: Math.round(performance.now()) % 100000 });
          if (fire) fireDue(id);
          setTimeout(step, nextWaitMs());
        } catch (err) {
          log("driver-error", { req: id, steps, err: String(err).slice(0, 200) });
          throw err;
        }
      };
      setTimeout(step, 0);
    });
  try {
    await Promise.race([done, loop()]);
    return await done;
  } finally {
    drivers.delete(d);
  }
}

// ---- request state for the root-cause trace (TRACE=1) ----
// What workerd can see of a request that awaits a managed task: timers it owns, pending I/O, waitUntil entries. Registered when the managed call
// starts and removed when it settles. Entries of requests that workerd cancelled are NOT removed (their `finally` never runs): that leak is the
// evidence, `awaitingSnapshot()` lists them at every native timer fire together with `request.signal.aborted`.
const awaiting = new Map(); // id -> { t0, signal, ownMonoTimers, pendingIo, waitUntilEntries }
function awaitingSnapshot() {
  return [...awaiting].map(([id, a]) => ({ req: id, ageMs: Math.round(performance.now() - a.t0), signalAborted: a.signal?.aborted ?? null, ownMonoTimers: a.ownMonoTimers, pendingIo: a.pendingIo, waitUntil: a.waitUntilEntries }));
}
function registerAwaiting(id, signal) {
  if (!trace.on) return;
  let own = 0;
  for (const e of monoEntries.values()) if (e.owner === id) own++;
  awaiting.set(id, { t0: performance.now(), signal, ownMonoTimers: own, pendingIo: 0, waitUntilEntries: 0 });
  log("await", { req: id, ownMonoTimers: own, pendingIo: 0, waitUntilEntries: 0 });
  signal?.addEventListener("abort", () => log("abort-signal", { req: id, afterMs: Math.round(performance.now() - awaiting.get(id)?.t0) }), { once: true });
}

// ---- lock configuration and state (mutexfifo) ----
// lockTimeoutMs: a waiter gives up (503 lock-timeout). holdTimeoutMs: a holder longer than this makes the runtime suspect (503 runtime-suspect, recycle).
// staleMs: a waiting ticket that stopped polling is dropped. holderStaleMs: a holder whose heartbeat stopped is an orphan (its request was cancelled).
// drainGraceMs: an orphan's lock is released once Mono has been idle this long. overdueMs: a Mono timeout this late is run by hand (it was cancelled).
const lockCfg = { lockTimeoutMs: 30000, holdTimeoutMs: 30000, staleMs: 2000, holderStaleMs: 250, drainGraceMs: 60, overdueMs: 250 };
export function setLockConfig(o) {
  for (const k of Object.keys(lockCfg)) if (Number.isFinite(o?.[k])) lockCfg[k] = o[k];
}
export const lockState = { held: null, queue: [], seq: 0, acq: 0, suspect: null, recycled: false, stats: { maxQueue: 0, lockTimeouts: 0, holdTimeouts: 0, abortedWaiters: 0, staleDropped: 0, rescues: 0, suspectRejects: 0, orphans: 0, orphanReleases: 0 } };
let lastMonoActivity = 0;

/** A failure the host maps to an HTTP status and an `X-CFW-Reason` header. */
export class CfwError extends Error {
  constructor(status, reason, message) {
    super(`CFW:${reason}: ${message}`);
    this.status = status;
    this.reason = reason;
  }
}
const sleep1 = () => new Promise((resolve) => setTimeout(resolve, 1));

/**
 * Mono timeouts that workerd cancelled (their owning request context ended) never fire and never clear: Mono's own "already scheduled" state
 * stays set and every later async continuation hangs. An entry that is overdue is therefore run by hand from the current (live) context.
 * Running a Mono callback early or twice is harmless (a spurious background job / timer tick does nothing).
 */
function rescueOverdue() {
  const now = performance.now();
  for (const [h, e] of monoEntries) {
    if (now - e.due < lockCfg.overdueMs) continue;
    monoEntries.delete(h);
    lockState.stats.rescues++;
    log("rescue", { kind: e.kind, ownerEnded: e.owner, lateMs: Math.round(now - e.due) });
    try {
      withCurrent("rescue", e.func);
    } catch (err) {
      log("fire-error", { kind: e.kind, err: String(err).slice(0, 200) });
    }
  }
}

/** Idle-aware pump: at least one macrotask, then until no Mono entry is pending (cancelled ones are rescued, so they cannot keep it spinning), at most 200 turns. */
async function lingerUntilIdle() {
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    rescueOverdue();
    if (monoEntries.size === 0) return;
  }
}

function markSuspect(reason) {
  if (lockState.suspect) return;
  lockState.suspect = { reason, at: Date.now() };
  lockState.held = null;
  lockState.queue.length = 0;
  log("suspect", { reason });
}

function removeTicket(t) {
  const i = lockState.queue.indexOf(t);
  if (i >= 0) lockState.queue.splice(i, 1);
}

/**
 * FIFO lock for async managed calls. A waiter polls with setTimeout(1) in its OWN request context (a waiter woken by another request is cancelled
 * first, S10 §4). Only the head of the queue may take the lock. A head that stopped polling (its request was cancelled) is dropped after
 * `staleMs`; `signal` abort drops it at once. The lock is tied to the managed call's promise, not to the request that made it.
 */
async function acquire(id, signal) {
  const ticket = { id, n: ++lockState.seq, t0: performance.now(), seen: performance.now(), gone: false, dropped: false, order: 0 };
  lockState.queue.push(ticket);
  lockState.stats.maxQueue = Math.max(lockState.stats.maxQueue, lockState.queue.length);
  const onAbort = () => {
    ticket.gone = true;
    lockState.stats.abortedWaiters++;
    removeTicket(ticket);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const now = performance.now();
      if (lockState.suspect) {
        removeTicket(ticket);
        lockState.stats.suspectRejects++;
        throw new CfwError(503, "runtime-suspect", `the .NET runtime of this isolate is suspect (${lockState.suspect.reason})`);
      }
      ticket.seen = now;
      rescueOverdue();
      while (lockState.queue[0] && lockState.queue[0] !== ticket && (lockState.queue[0].gone || now - lockState.queue[0].seen > lockCfg.staleMs)) {
        const dead = lockState.queue.shift();
        dead.dropped = true;
        lockState.stats.staleDropped++;
      }
      if (ticket.dropped && !ticket.gone) {
        ticket.dropped = false; // we were judged stale (e.g. a long CPU burst) but are alive: back to the tail
        lockState.queue.push(ticket);
      }
      const h = lockState.held;
      if (h && !h.orphan && now - h.seen > lockCfg.holderStaleMs) {
        // The holder's heartbeat stopped: its request context is gone, so the promise of its managed call can never settle (a promise created by a
        // request that has ended cannot be settled by anyone else) and release-on-settle will not run. Treat the call as orphaned.
        h.orphan = true;
        lockState.stats.orphans++;
        log("orphan", { holder: h.id, silentMs: Math.round(now - h.seen) });
      }
      if (h && h.orphan && monoEntries.size === 0 && now - lastMonoActivity > lockCfg.drainGraceMs) {
        // Mono has finished (or nothing of it is pending): the orphan's work is done as far as the host can tell. Limitation: an orphan that is waiting on
        // a JS promise (an in-flight fetch) shows no Mono entries and is released early.
        lockState.stats.orphanReleases++;
        log("orphan-release", { holder: h.id });
        lockState.held = null;
        continue;
      }
      if (lockState.held && now - lockState.held.since > lockCfg.holdTimeoutMs) {
        lockState.stats.holdTimeouts++;
        const holder = lockState.held.id;
        markSuspect(`holder ${holder} held the lock longer than ${lockCfg.holdTimeoutMs} ms`);
        continue;
      }
      if (!lockState.held && lockState.queue[0] === ticket) {
        lockState.queue.shift();
        ticket.order = ++lockState.acq;
        lockState.held = { id, since: now, seen: now, orphan: false, done: false };
        return ticket;
      }
      if (now - ticket.t0 > lockCfg.lockTimeoutMs) {
        removeTicket(ticket);
        lockState.stats.lockTimeouts++;
        throw new CfwError(503, "lock-timeout", `waited longer than ${lockCfg.lockTimeoutMs} ms for the .NET runtime lock`);
      }
      await sleep1();
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

function releaseLock(id) {
  if (lockState.held?.id === id) {
    lockState.held.done = true;
    lockState.held = null;
  }
}

/**
 * Runs in the holder's own request context while its managed call is in flight: keeps the context busy (it can never look idle to workerd, whatever
 * Mono arms) and proves liveness. When the context is cancelled the loop stops and waiters see the heartbeat go stale. It also stops at the hold timeout,
 * so a stuck call does not keep its request alive forever.
 */
function startHeartbeat(holder) {
  const beat = () => {
    if (holder.done || lockState.held !== holder) return;
    const now = performance.now();
    holder.seen = now;
    if (now - holder.since > lockCfg.holdTimeoutMs) return;
    setTimeout(beat, 5);
  };
  setTimeout(beat, 5);
}

/** Releases an isolate that is suspect: S8's JS-allocation trick ends the isolate after the response (bystander requests on it fail with 1102). */
async function recycleIsolate() {
  if (lockState.recycled) return;
  lockState.recycled = true;
  const hog = [];
  for (let i = 0; i < 40; i++) hog.push(new Uint8Array(16 * 1024 * 1024).fill(1)); // about 640 MiB of JS memory
  isolate.hog = hog.length;
}

// ---- earlier mutex variants (kept for the evidence; the fixed one is `mutexfifo`) ----
let lockHeld = false;
const waiters = [];

async function withMutex(id, poll, fn) {
  if (poll) {
    while (lockHeld) await new Promise((r) => setTimeout(r, 1)); // wake-up comes from this request's own timer
    lockHeld = true;
  } else if (lockHeld) {
    await new Promise((resolve) => waiters.push(resolve)); // woken by another request resolving this promise
    // lockHeld stays true: ownership is handed over directly
  } else {
    lockHeld = true;
  }
  try {
    return await fn();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else lockHeld = false;
  }
}

/** Resolves once Mono has no pending zero-delay background job (at least one macrotask, at most 200). `mutexlinger` (v1): reads entries that cancelled timeouts never remove. */
async function lingerUntilIdleV1() {
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (![...monoEntries.values()].some((e) => e.kind === "bg")) return;
  }
}

/**
 * Runs `call(exports)` (a managed call that may return a Promise) under the selected mode.
 * `ctxLike` is the ExecutionContext (Worker) or DurableObjectState (DO); `isAsync` says whether the call awaits managed timers;
 * `signal` is `request.signal` when there is one; `cfg` overrides the lock timeouts; `info` receives the ticket numbers (FIFO evidence).
 */
export async function run({ mode, traceOn, ctxLike, id, isAsync, call, signal, cfg, info, recycle, zombie }) {
  const rt = await ensureRuntime(mode, traceOn);
  isolate.requests++;
  if (isAsync) isolate.asyncCalls++;
  if (cfg) setLockConfig(cfg);
  const invoke = () => withCurrent(id, () => call(rt.exports));
  const fifo = mode === "mutexfifo" || mode === "mutexfifo-all"; // -all: sync calls take the lock too (A/B test of the mixed-load stuck-holder events)
  let needRecycle = false;
  try {
    log("call", { req: id, isAsync });
    let result;
    if (fifo) {
      if (lockState.suspect) {
        lockState.stats.suspectRejects++;
        needRecycle = true;
        throw new CfwError(503, "runtime-suspect", `the .NET runtime of this isolate is suspect (${lockState.suspect.reason})`);
      }
      if (!isAsync && mode !== "mutexfifo-all") {
        result = await invoke();
      } else {
        let ticket;
        try {
          ticket = await acquire(id, signal);
        } catch (e) {
          needRecycle = !!lockState.suspect;
          throw e;
        }
        if (info) {
          info.ticket = ticket.n;
          info.acquireOrder = ticket.order;
        }
        let p;
        try {
          p = invoke();
        } catch (e) {
          releaseLock(id);
          throw e;
        }
        if (zombie) {
          // Test hook: behave like a request whose context was cancelled right after the call started (no heartbeat, no release, no settle observer).
          awaiting.delete(id);
          return "zombie";
        }
        startHeartbeat(lockState.held);
        Promise.resolve(p).then(() => releaseLock(id), () => releaseLock(id)); // fast path; if the request was cancelled this never runs (see `orphan` in acquire)
        registerAwaiting(id, signal);
        try {
          result = await p;
        } finally {
          releaseLock(id);
        }
        awaiting.delete(id);
      }
    } else if (mode === "mutex" || mode === "mutex-all" || mode === "mutexpoll" || mode === "mutexlinger") {
      const take = isAsync || mode === "mutex-all";
      result = take ? await withMutex(id, mode === "mutexpoll" || mode === "mutexlinger", async () => await invoke()) : await invoke();
    } else if (mode === "ctx" || mode === "keepalive") {
      result = isAsync ? await driven(id, invoke(), mode === "ctx") : invoke();
    } else if (mode === "gate" && ctxLike?.blockConcurrencyWhile) {
      result = await ctxLike.blockConcurrencyWhile(async () => await invoke());
    } else if (isAsync && trace.on) {
      const p = invoke();
      registerAwaiting(id, signal);
      result = await p;
      awaiting.delete(id);
    } else {
      result = await invoke();
    }
    log("settle", { req: id, ok: true });
    return result;
  } catch (e) {
    isolate.failedCalls++;
    log("settle", { req: id, ok: false, err: String(e).slice(0, 160) });
    throw e;
  } finally {
    // DEC-65 timer pump (all modes): keep the context alive one macrotask so Mono's zero-delay timeouts fire.
    // `mutexlinger`/`mutexfifo`: idle-aware pump, keep going until no Mono timeout is pending (a flag stranded by a cancelled timeout wedges the isolate).
    if (fifo) ctxLike?.waitUntil(lingerUntilIdle());
    else if (mode === "mutexlinger") ctxLike?.waitUntil(lingerUntilIdleV1());
    else ctxLike?.waitUntil(new Promise((resolve) => setTimeout(resolve, 0)));
    if (needRecycle && recycle) ctxLike?.waitUntil(recycleIsolate());
  }
}

export function setPollMs(ms) {
  pollMs = ms;
}
export function setKickMs(ms) {
  kickMs = ms;
}
