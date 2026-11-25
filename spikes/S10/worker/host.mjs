// S10 host shim: S1/S5 host plus the candidate fixes for overlapping async .NET invocations on one isolate.
// MODE (text binding `MODE`, set by S10_MODE at deploy time) selects the fix; the runtime is started identically in all modes:
//   pump       baseline = DEC-65 only (ctx.waitUntil(setTimeout 0) after the handler). Known to fail K-1 of K overlapping async calls.
//   mutex      candidate 1: one *async* .NET call in flight per isolate; waiters are woken by resolving their promise (handoff).
//   mutexlinger as `mutexpoll`, plus an idle-aware pump: the post-handler linger lasts until Mono has no pending background job.
//   mutex-all  as `mutex`, but sync calls also take the lock.
//   mutexpoll  as `mutex`, but a waiter polls from its own request context (setTimeout 1) instead of being woken by another request.
//   ctx        candidate 2: Mono's single timer/background-job slot is re-implemented so that it is never cancelled by another
//              request, and every in-flight request drives it from a poll loop in its own context (see `installCtxScheduler`).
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
  maxInFlight: 0,
  inFlight: 0,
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
const hostImports = {
  hostUpper: (s) => s.toUpperCase(),
  hostDelay: (ms) => new Promise((resolve) => jsTimer(resolve, ms)),
  hostDelayValue: (ms, value) => new Promise((resolve) => jsTimer(() => resolve(value), ms)),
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

function classify(func, ms) {
  // The timer callback is a named (unminified) export of dotnet.runtime.js; the background job is a minified local (`xa`), always scheduled with 0.
  if (func.name === "mono_wasm_schedule_timer_tick") return "timer";
  if (ms !== 0) throw new Error(`S10 scheduler: unexpected safeSetTimeout callback '${func.name}' with delay ${ms}`);
  return "bg";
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
      const kind = classify(func, ms);
      const owner = current;
      log("sched", { kind, ms, by: owner });
      const handle = origSet(() => {
        monoEntries.delete(handle);
        log("fire", { kind, owner, runs: owner });
        withCurrent(owner, func);
      }, ms);
      monoEntries.set(handle, { kind, owner });
      return handle;
    };
    return;
  }

  // `ctx`: never create a real timer for Mono. Record the request (Mono) wants a callback `ms` from now; request drivers fire it.
  Module.safeSetTimeout = (func, ms) => {
    const kind = classify(func, ms);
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

/** Resolves once Mono has no pending zero-delay background job (at least one macrotask, at most 200). */
async function lingerUntilIdle() {
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (![...monoEntries.values()].some((e) => e.kind === "bg")) return;
  }
}

// ---- mutex (candidates 1) ----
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

/**
 * Runs `call(exports)` (a managed call that may return a Promise) under the selected mode.
 * `ctxLike` is the ExecutionContext (Worker) or DurableObjectState (DO); `isAsync` says whether the call awaits managed timers.
 */
export async function run({ mode, traceOn, ctxLike, id, isAsync, call }) {
  const rt = await ensureRuntime(mode, traceOn);
  isolate.requests++;
  isolate.inFlight++;
  isolate.maxInFlight = Math.max(isolate.maxInFlight, isolate.inFlight);
  if (isAsync) isolate.asyncCalls++;
  const invoke = () => withCurrent(id, () => call(rt.exports));
  try {
    log("call", { req: id, isAsync });
    let result;
    if (mode === "mutex" || mode === "mutex-all" || mode === "mutexpoll" || mode === "mutexlinger") {
      const take = isAsync || mode === "mutex-all";
      result = take ? await withMutex(id, mode === "mutexpoll" || mode === "mutexlinger", async () => await invoke()) : await invoke();
    } else if (mode === "ctx" || mode === "keepalive") {
      result = isAsync ? await driven(id, invoke(), mode === "ctx") : invoke();
    } else if (mode === "gate" && ctxLike?.blockConcurrencyWhile) {
      result = await ctxLike.blockConcurrencyWhile(async () => await invoke());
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
    isolate.inFlight--;
    // DEC-65 timer pump (all modes): keep the context alive one macrotask so Mono's zero-delay timeouts fire.
    // `mutexlinger`: idle-aware pump, keep going until no Mono background job is pending (a flag stranded by a cancelled timeout wedges the isolate).
    if (mode === "mutexlinger") ctxLike?.waitUntil(lingerUntilIdle());
    else ctxLike?.waitUntil(new Promise((resolve) => setTimeout(resolve, 0)));
  }
}

export function setPollMs(ms) {
  pollMs = ms;
}
export function setKickMs(ms) {
  kickMs = ms;
}
