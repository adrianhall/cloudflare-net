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
import buildInfo from "./build-info.generated.mjs";

void nativeModule; // referenced so Wrangler bundles it; the loader finds it through bootConfig

export const isolate = {
  id: Math.random().toString(16).slice(2, 10),
  startedAt: Date.now(),
  mode: "pump",
  requests: 0,
  asyncCalls: 0,
  failedCalls: 0,
  // Managed async calls in flight at the JS export boundary (started, promise not yet settled). `reentries` counts calls that STARTED while another
  // one was active: the re-entrancy check (S10 has no managed code of its own, so it is counted where the host calls into .NET).
  active: 0,
  maxActive: 0,
  reentries: 0,
  // Same idea, but calls whose request context is gone (orphans, whose promise can never settle) stop counting: a start while a LIVE call is active is a real re-entry.
  activeLive: 0,
  liveReentries: 0,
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
export const hostConfig = { delayIo: "timer", fetchUrl: "https://cloudflare.com/cdn-cgi/trace", stallMs: 0, simRefuse: 0, simOther: 0, simExit: false }; // sim*: test switches for the scheduler fallback (refuse the next N timeouts like workerd, throw another error, throw ExitStatus from a fake fire)
/** Test hook: block the isolate's event loop for `ms` (a CPU stall), as a long synchronous computation would. */
function busyWait(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* spin */ }
}
const hostImports = {
  hostUpper: (s) => s.toUpperCase(),
  hostDelay: (ms) => (hostConfig.stallMs && busyWait(hostConfig.stallMs), hostConfig.delayIo === "fetch" ? fetch(hostConfig.fetchUrl).then((r) => r.text()).then(() => undefined) : new Promise((resolve) => jsTimer(resolve, ms))),
  // ms < 0: a JS promise that never settles (the stuck-holder simulation: C# `CallAsyncImport(-1)` never completes).
  hostDelayValue: (ms, value) => (ms < 0 ? new Promise(() => {}) : new Promise((resolve) => jsTimer(() => resolve(value), ms))),
  hostFetchText: async (url) => (await fetch(url)).text(),
};

let runtimePromise;

/** Returns the memoised .NET runtime API and the exports of the app assembly (Lazy, DEC-15). */
let schedFallback = true;
let fireFake = null;
let fireRescuedReal = null;
let fakeHandles = 0;
export function setSchedFallback(on) {
  schedFallback = on !== false;
}
export function ensureRuntime(mode, traceOn) {
  return (runtimePromise ??= start(mode, traceOn).catch((err) => {
    runtimePromise = undefined;
    isolate.startError = String(err?.message ?? err).slice(0, 200);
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

/**
 * Keepalive accounting. The Emscripten glue's `safeSetTimeout` does `runtimeKeepalivePush()` and then `setTimeout(() => { runtimeKeepalivePop(); callUserCallback(func); })`.
 * If the `setTimeout` throws, the push stays unbalanced. The host counts every push and pop it can see (glue push per `safeSetTimeout` call, glue pop per real fire,
 * its own pops for rethrown refusals / fake fires / rescued real entries, the runtime's own calls through `Module.runtimeKeepalive*`) so that
 * `pushes - pops - pending` can be read from /summary: 0 means balanced.
 */
export const ka = { gluePushes: 0, monoPushes: 0, gluePops: 0, monoPops: 0, ownPops: 0, compensationPushes: 0 };
export const sched = { schedErrors: 0, fallbackFires: 0, fakeExitStatus: 0, rescuedReal: 0, rethrown: 0, doubleFireCompensated: 0 };
export function keepaliveBalance() {
  const pushes = ka.gluePushes + ka.monoPushes + ka.compensationPushes;
  const pops = ka.gluePops + ka.monoPops + ka.ownPops;
  return { pushes, pops, pending: monoEntries.size, balance: pushes - pops - monoEntries.size, ...ka };
}
/** The exact refusal workerd gives for a timer armed outside any request context (`Error`, message starts with this text). Anything else is not ours to swallow. */
const GLOBAL_SCOPE_REFUSAL = "Disallowed operation called within global scope";
function isGlobalScopeRefusal(err) {
  return err instanceof Error && typeof err.message === "string" && err.message.startsWith(GLOBAL_SCOPE_REFUSAL);
}
const isExitStatus = (e) => e?.name === "ExitStatus";

function installSchedulerHook(Module, mode) {
  if (typeof Module.safeSetTimeout !== "function") throw new Error("S10 scheduler: Module.safeSetTimeout missing (runtime layout changed)");
  if (typeof Module.runtimeKeepalivePush !== "function" || typeof Module.runtimeKeepalivePop !== "function") throw new Error("S10 scheduler: runtimeKeepalive hooks missing");
  const origSet = Module.safeSetTimeout.bind(Module);
  const kaPush = Module.runtimeKeepalivePush.bind(Module);
  const kaPop = Module.runtimeKeepalivePop.bind(Module);
  Module.runtimeKeepalivePush = () => (ka.monoPushes++, kaPush());
  Module.runtimeKeepalivePop = () => (ka.monoPops++, kaPop());
  // The glue exports (assert-runtime A7-A9) are required: fail at install, never skip silently. Skipping `maybeExit` would let the runtime keep a stale "nothing keeps me alive" state after a fallback ran, so the exit decision of the glue would never be taken for fake entries.
  for (const name of ["runtimeKeepalivePush", "runtimeKeepalivePop", "maybeExit"]) if (typeof Module[name] !== "function") throw new Error(`CFW2011-class failure: the runtime glue does not export Module.${name} (assert-runtime A7-A9)`);
  const maybeExit = Module.maybeExit.bind(Module);

  /**
   * What the glue's `callUserCallback` does, for the callbacks the host fires itself (fake entries, rescued real entries): run, treat ExitStatus / "unwind" as
   * handled, rethrow anything else, then `maybeExit()`. A thrown ExitStatus is counted and ALWAYS logged (not only with TRACE): it means the runtime exited while a
   * fallback ran, input for DEC-68.
   */
  const callUserCallbackLike = (fn, what) => {
    try {
      return fn();
    } catch (e) {
      if (isExitStatus(e) || e === "unwind") {
        if (isExitStatus(e)) {
          sched.fakeExitStatus++;
          rec("exit-status-from-fallback", { what, status: e.status });
          incident("exit-status", { what, status: e.status });
          console.error(JSON.stringify({ s10: "exit-status-from-fallback", what, status: e.status, isolate: isolate.id }));
        }
        return;
      }
      throw e;
    } finally {
      try {
        maybeExit();
      } catch {
        /* the glue swallows this too (handleException) */
      }
    }
  };
  fireFake = (e) => {
    lastMonoActivity = performance.now();
    sched.fallbackFires++;
    rec("m-fake-fire", { kind: e.kind, owner: e.owner });
    ka.ownPops++;
    kaPop(); // the +1 the glue made before its setTimeout threw is released now, as the glue would have released it at the real fire
    callUserCallbackLike(() => {
      if (hostConfig.simExit) throw Object.assign(new Error("Program terminated with exit(0)"), { name: "ExitStatus", status: 0 });
      return withCurrent(e.owner, e.func);
    }, "fake-fire");
  };
  fireRescuedReal = (e) => {
    sched.rescuedReal++;
    e.state.rescued = true; // the cancelled real timeout will not fire; if it was merely late it must not pop a second time (see onFire)
    ka.ownPops++;
    kaPop();
    callUserCallbackLike(() => withCurrent("rescue", e.func), "rescued-real");
  };
  const origClear = globalThis.clearTimeout.bind(globalThis);
  ctxMode = mode === "ctx";
  monoModule = Module;
  if (ctxMode) installMonotonicClock();

  globalThis.clearTimeout = (h) => {
    const e = monoEntries.get(h);
    if (e) {
      lastMonoActivity = performance.now();
      monoEntries.delete(h);
      if (e.fake) return;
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
      rec("m-sched", { kind, ms, owner });
      let handle;
      let fake = false;
      const state = { rescued: false };
      const onFire = () => {
        ka.gluePops++; // the glue popped the keepalive just before calling us
        if (state.rescued) {
          // The host already ran this callback (it looked cancelled) and popped for it; the late real timeout must not pop a second time.
          ka.compensationPushes++;
          sched.doubleFireCompensated++;
          kaPush();
          return;
        }
        lastMonoActivity = performance.now();
        rec("m-fire", { kind, owner });
        const snap = trace.on && kind === "timer" ? awaitingSnapshot() : null; // measured now, with the firing entry still counted
        monoEntries.delete(handle);
        log("fire", { kind, owner, runs: owner, ...(snap ? { awaiting: snap } : {}) });
        withCurrent(owner, func);
      };
      ka.gluePushes++; // safeSetTimeout pushes before it calls setTimeout, whether or not setTimeout throws
      try {
        if (hostConfig.simRefuse > 0) {
          hostConfig.simRefuse--;
          kaPush(); // the glue pushes before its setTimeout throws
          throw new Error(`${GLOBAL_SCOPE_REFUSAL} (simulated). Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope.`);
        }
        if (hostConfig.simOther > 0) {
          hostConfig.simOther--;
          kaPush();
          throw new TypeError("simulated unrelated failure of setTimeout");
        }
        handle = origSet(onFire, ms);
      } catch (err) {
        if (!isGlobalScopeRefusal(err)) {
          // Not the known refusal: release the push the glue made and let the error through unchanged.
          sched.rethrown++;
          ka.ownPops++;
          kaPop();
          throw err;
        }
        // A timeout armed from a continuation that belongs to no request (performance.now() = 0 there): workerd refuses it. Mono thinks it scheduled one.
        rec("m-sched-error", { kind, ms, owner, nowIs: performance.now(), err: String(err.message).slice(0, 200) });
        incident("sched-error", { kind, err: String(err.message).slice(0, 200) });
        sched.schedErrors++;
        lockState.stats.schedErrors = sched.schedErrors;
        if (!schedFallback) {
          ka.ownPops++;
          kaPop();
          throw err;
        }
        // The glue's +1 stays as the keepalive of this pending (fake) entry: it is released when the entry fires (fireFake) or when Mono clears it.
        handle = `S10fake${++fakeHandles}`;
        fake = true;
      }
      // `due` is performance.now() + ms: a zero-delay background job is due at once, a timer when its delay has elapsed. A fake entry is fired by rescueOverdue from a
      // live context at that time (not earlier: a refused 50 ms timer must not fire after 0 ms); a real entry is only rescued when it is 250 ms overdue (cancelled).
      monoEntries.set(handle, { kind, owner, func, due: performance.now() + ms, fake, state });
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
// What is MEASURED here: for every request that awaits a managed task, the number of Mono timeouts it owns (`ownMonoTimers`, counted live from the host's
// own record of every timeout Mono armed, with the context that armed it), re-read at every native timer fire, at registration and at +8 ms after the
// owner's registration; `request.signal.aborted`; and the age. What is NOT measured: pending I/O and `waitUntil` entries (the test routes issue none by
// construction: the handler calls no fetch and registers `waitUntil` only in its `finally`), and the moment workerd cancels a request (the JS side is
// never told; the entries of cancelled requests are not removed, which is how they show up as "still awaiting").
const awaiting = new Map(); // id -> { t0, signal, ownAtRegistration }
function liveOwnTimers(id) {
  let n = 0;
  for (const e of monoEntries.values()) if (e.owner === id) n++;
  return n;
}
function awaitingSnapshot() {
  return [...awaiting].map(([id, a]) => ({ req: id, ageMs: Math.round(performance.now() - a.t0), signalAborted: a.signal?.aborted ?? null, ownMonoTimersLive: liveOwnTimers(id), ownMonoTimersAtRegistration: a.ownAtRegistration }));
}
function registerAwaiting(id, signal) {
  if (!trace.on) return;
  const own = liveOwnTimers(id);
  awaiting.set(id, { t0: performance.now(), signal, ownAtRegistration: own });
  log("await", { req: id, ownMonoTimersLive: own });
  // The owner of a native timer (it has a pending timer anyway, so this adds nothing to it) records a snapshot 8 ms later: after the 4-8 ms at which the
  // other requests were cancelled in the failing runs.
  if (own > 0) setTimeout(() => log("state+8ms", { by: id, awaiting: awaitingSnapshot() }), 8);
  signal?.addEventListener("abort", () => log("abort-signal", { req: id, afterMs: Math.round(performance.now() - awaiting.get(id)?.t0) }), { once: true });
}

// ---- flight recorder (always on): lock/Mono/heartbeat/poll timeline for incident analysis (round 3, C1) ----
// A ring of the last RING events: acquire, release (with the hold time), Mono timer sched/fire/clear (kind, due, owner), heartbeat gaps and waiter-poll gaps
// longer than GAP_MS, orphan/rescue/suspect/timeouts. An INCIDENT (suspect, lock-timeout, hold time above SLOW_HOLD_MS, orphan) freezes a copy of the ring
// together with the Mono entries, the lock state and the heartbeat / poll timestamps, so a stuck holder can be analysed after the fact (`/incidents`).
const RING = 4000;
const GAP_MS = 30;
const SLOW_HOLD_MS = 3000;
const ring = [];
function rec(ev, data) {
  if (ring.length >= RING) ring.shift();
  ring.push({ t: Math.round(performance.now() * 10) / 10, ev, ...data });
}
export const incidents = [];
const liveCalls = new Map(); // call id -> { live }: a call stops being live when its request context is declared gone (orphan)
function markNotLive(id) {
  const c = liveCalls.get(id);
  if (c?.live) {
    c.live = false;
    isolate.activeLive--;
  }
}
function incident(kind, extra = {}) {
  if (incidents.length >= 6) return;
  const now = performance.now();
  incidents.push({
    kind,
    atWall: new Date().toISOString(),
    atPerfNow: Math.round(now),
    ...extra,
    held: lockState.held && { id: lockState.held.id, heldForMs: Math.round(now - lockState.held.since), silentForMs: Math.round(now - lockState.held.seen), orphan: lockState.held.orphan },
    queue: lockState.queue.map((t) => ({ id: t.id, n: t.n, waitedMs: Math.round(now - t.t0), sincePollMs: Math.round(now - t.lastPoll), silentMs: Math.round(t.silentMs) })),
    monoEntries: [...monoEntries].map(([h, e]) => ({ handle: String(h), kind: e.kind, owner: e.owner, dueInMs: Math.round(e.due - now) })),
    lastMonoActivityAgoMs: Math.round(now - lastMonoActivity),
    stats: { ...lockState.stats },
    ring: ring.slice(-1200),
  });
}
// hold-time distribution (acquire -> release): exact samples (reservoir of the last 50 000) and a histogram that survives in per-response summaries
const holdSamples = [];
const HOLD_BUCKETS = [50, 100, 150, 200, 300, 500, 1000, 3000, Infinity];
const holdHist = HOLD_BUCKETS.map(() => 0);
function recordHold(ms) {
  if (holdSamples.length >= 50000) holdSamples.shift();
  holdSamples.push(ms);
  holdHist[HOLD_BUCKETS.findIndex((b) => ms < b)]++;
}
const pct = (arr, p) => {
  if (!arr.length) return null;
  const v = [...arr].sort((a, b) => a - b);
  return Math.round(v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))] * 10) / 10;
};
/** Compact lock summary: counters, suspect flag, hold-time distribution. Attached to responses on `?ls=1` and to /info. */
export function lockSummary() {
  return {
    suspect: lockState.suspect ? lockState.suspect.reason : null,
    stats: { ...lockState.stats },
    incidents: incidents.length,
    incidentKinds: incidents.map((i) => i.kind),
    hold: { n: holdSamples.length, p50: pct(holdSamples, 50), p95: pct(holdSamples, 95), max: holdSamples.length ? Math.max(...holdSamples.slice(-50000)) : null, hist: holdHist.slice() },
    managed: { active: isolate.active, maxActive: isolate.maxActive, reentries: isolate.reentries, liveReentries: isolate.liveReentries },
    sched: { ...sched },
    keepalive: keepaliveBalance(),
    build: buildInfo.sha,
  };
}

// ---- lock configuration and state (mutexfifo) ----
// lockTimeoutMs: a waiter gives up (503 lock-timeout). holdTimeoutMs: a holder longer than this makes the runtime suspect (503 runtime-suspect, recycle).
// staleMs: a waiting ticket that stopped polling is dropped. holderStaleMs: a holder whose heartbeat stopped is an orphan (its request was cancelled).
// drainGraceMs: an orphan's lock is released once Mono has been idle this long. overdueMs: a Mono timeout this late is run by hand (it was cancelled).
const lockCfg = { lockTimeoutMs: 30000, holdTimeoutMs: 30000, staleMs: 2000, holderStaleMs: 250, drainGraceMs: 60, overdueMs: 250, onTimeMs: 50, orphanMode: "ontime" };
export function setLockConfig(o) {
  for (const k of Object.keys(lockCfg)) if (Number.isFinite(o?.[k])) lockCfg[k] = o[k];
  if (o?.orphanMode === "legacy" || o?.orphanMode === "ontime") lockCfg.orphanMode = o.orphanMode;
}
export const lockState = { held: null, queue: [], seq: 0, acq: 0, suspect: null, recycled: false, stats: { orphanCleared: 0, maxQueue: 0, lockTimeouts: 0, holdTimeouts: 0, abortedWaiters: 0, staleDropped: 0, rescues: 0, suspectRejects: 0, orphans: 0, orphanReleases: 0 } };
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
    if (now - e.due < (e.fake ? 0 : lockCfg.overdueMs)) continue; // a fake entry is fired when it is due; a real one when it is overdueMs late
    monoEntries.delete(h);
    lockState.stats.rescues++;
    rec("rescue", { kind: e.kind, owner: e.owner, lateMs: Math.round(now - e.due) });
    log("rescue", { kind: e.kind, ownerEnded: e.owner, lateMs: Math.round(now - e.due) });
    try {
      if (e.fake) fireFake(e);
      else fireRescuedReal(e);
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
  rec("suspect", { reason });
  incident("suspect", { reason });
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
  const ticket = { id, n: ++lockState.seq, t0: performance.now(), seen: performance.now(), lastPoll: performance.now(), hbHolder: null, hbSeen: 0, silentMs: 0, gone: false, dropped: false, order: 0 };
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
      const lag = now - ticket.lastPoll; // how late THIS waiter's own poll is: a CPU stall delays every timer in the isolate, the holder's heartbeat included
      ticket.lastPoll = now;
      if (lag > GAP_MS) rec("poll-gap", { id, lagMs: Math.round(lag) });
      if (h && lockCfg.orphanMode === "legacy") {
        // Round-1/2 rule, kept for the stall test: 250 ms of heartbeat silence marks an orphan, never cleared.
        if (!h.orphan && now - h.seen > lockCfg.holderStaleMs) {
          h.orphan = true;
          lockState.stats.orphans++;
          markNotLive(h.id);
          rec("orphan", { holder: h.id, rule: "legacy" });
          incident("orphan", { holder: h.id, rule: "legacy" });
          log("orphan", { holder: h.id, silentMs: Math.round(now - h.seen), rule: "legacy" });
        }
      } else if (h) {
        // A holder is an orphan only if its heartbeat stayed silent for `holderStaleMs` while this waiter's OWN polls were on time (lag < onTimeMs). A silence that
        // coincides with late polls is a stall of the whole isolate (long CPU burst, the holder is alive and will beat again), not a dead request, and adds
        // nothing. A heartbeat that resumes clears the mark. There is no end-of-request signal to use instead: request.signal never fired (S10 §5.1).
        if (ticket.hbHolder !== h || ticket.hbSeen !== h.seen) {
          ticket.hbHolder = h;
          ticket.hbSeen = h.seen;
          ticket.silentMs = 0;
          if (h.orphan) {
            h.orphan = false;
            lockState.stats.orphanCleared++;
            rec("orphan-cleared", { holder: h.id });
            log("orphan-cleared", { holder: h.id });
          }
        } else if (lag < lockCfg.onTimeMs) {
          ticket.silentMs += lag;
        }
        if (!h.orphan && ticket.silentMs >= lockCfg.holderStaleMs) {
          h.orphan = true;
          lockState.stats.orphans++;
          markNotLive(h.id);
          rec("orphan", { holder: h.id, rule: "ontime", silentMs: Math.round(ticket.silentMs) });
          incident("orphan", { holder: h.id, rule: "ontime", silentMs: Math.round(ticket.silentMs) });
          log("orphan", { holder: h.id, silentMs: Math.round(ticket.silentMs), rule: "ontime" });
        }
      }
      if (h && h.orphan && monoEntries.size === 0 && now - lastMonoActivity > lockCfg.drainGraceMs) {
        // Mono has finished (or nothing of it is pending): the orphan's work is done as far as the host can tell. Limitation: an orphan that is waiting on
        // a JS promise (an in-flight fetch) shows no Mono entries and is released early.
        lockState.stats.orphanReleases++;
        rec("orphan-release", { holder: h.id, heldForMs: Math.round(now - h.since) });
        log("orphan-release", { holder: h.id });
        lockState.held = null;
        continue;
      }
      if (lockState.held && now - lockState.held.since > lockCfg.holdTimeoutMs) {
        lockState.stats.holdTimeouts++;
        const holder = lockState.held.id;
        rec("hold-timeout", { holder });
        markSuspect(`holder ${holder} held the lock longer than ${lockCfg.holdTimeoutMs} ms`);
        continue;
      }
      if (!lockState.held && lockState.queue[0] === ticket) {
        lockState.queue.shift();
        ticket.order = ++lockState.acq;
        lockState.held = { id, since: now, seen: now, orphan: false, done: false };
        rec("acquire", { id, ticket: ticket.n, waitMs: Math.round(now - ticket.t0) });
        return ticket;
      }
      if (now - ticket.t0 > lockCfg.lockTimeoutMs) {
        removeTicket(ticket);
        lockState.stats.lockTimeouts++;
        rec("lock-timeout", { id, waitedMs: Math.round(now - ticket.t0) });
        incident("lock-timeout", { id });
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
    const holdMs = performance.now() - lockState.held.since;
    lockState.held.done = true;
    lockState.held = null;
    recordHold(holdMs);
    rec("release", { id, holdMs: Math.round(holdMs) });
    if (holdMs > SLOW_HOLD_MS) incident("slow-hold", { id, holdMs: Math.round(holdMs) });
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
    if (now - holder.seen > GAP_MS) rec("hb-gap", { holder: holder.id, gapMs: Math.round(now - holder.seen) });
    holder.seen = now;
    rescueOverdue();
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
export async function run({ mode, traceOn, ctxLike, id, isAsync, call, signal, cfg, info, recycle, zombie, schedFallback: fb }) {
  setSchedFallback(fb);
  const rt = await ensureRuntime(mode, traceOn);
  isolate.requests++;
  if (isAsync) isolate.asyncCalls++;
  if (cfg) setLockConfig(cfg);
  const invoke0 = () => withCurrent(id, () => call(rt.exports));
  // Re-entrancy counter at the managed boundary (async calls only): a call that starts while another is still active is a re-entry.
  const invoke = () => {
    if (!isAsync) return invoke0();
    if (isolate.active > 0) isolate.reentries++;
    if (isolate.activeLive > 0) isolate.liveReentries++;
    isolate.active++;
    isolate.activeLive++;
    const rec1 = { live: true };
    liveCalls.set(id, rec1);
    isolate.maxActive = Math.max(isolate.maxActive, isolate.active);
    let p;
    try {
      p = invoke0();
    } catch (e) {
      isolate.active--;
      if (rec1.live) isolate.activeLive--;
      liveCalls.delete(id);
      throw e;
    }
    const done = () => {
      isolate.active--;
      if (rec1.live) { rec1.live = false; isolate.activeLive--; }
      liveCalls.delete(id);
    };
    Promise.resolve(p).then(done, done);
    return p;
  };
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

/** Runtime state of this isolate for response headers: ok | suspect (lock holder never completed) | dead (runtime start failed). */
export function runtimeState() {
  return lockState.suspect ? "suspect" : isolate.startError ? "dead" : "ok";
}
/** C2 control (b): run the S8 recycle (JS-memory allocation after the response) WITHOUT any stuck holder. */
export function forceRecycle(ctxLike) {
  // Let the response (with the isolate id in its headers) leave first: the allocation below is synchronous and ends the isolate.
  ctxLike.waitUntil((async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await recycleIsolate();
  })());
}
