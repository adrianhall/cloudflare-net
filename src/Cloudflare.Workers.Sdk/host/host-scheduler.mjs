// @ts-check
// Scheduler fallback and linger of the host (DEC-69, DEC-65). Separate from host.mjs, which imports the .NET loader and cannot be loaded by
// a plain Node test: this file has no imports, so the clearTimeout / refusal / rescue logic is unit-tested directly.

/** @typedef {{ kind: string, func: Function, due: number, fake: boolean, state: { rescued: boolean } }} MonoEntry */

/** Mono's pending timeouts, by handle. Cancelled ones (their request context ended) never fire and are rescued by hand. @type {Map<unknown, MonoEntry>} */
export const monoEntries = new Map();
/** `onArm` is called whenever Mono arms a timer or job (host.mjs counts the ones armed while a workflow run is released). */
export const schedState = { lastMonoActivity: 0, rescues: 0, fakeHandles: 0, overdueMs: 250, onArm: /** @type {(() => void) | null} */ (null) };
/** @type {((e: MonoEntry) => void) | null} */
let fireFake = null;
/** @type {((e: MonoEntry) => void) | null} */
let fireRescuedReal = null;

/** The exact refusal workerd gives for a timer armed outside any request context. Anything else is not ours to swallow. */
const GLOBAL_SCOPE_REFUSAL = "Disallowed operation called within global scope";
/** @param {any} err */
const isGlobalScopeRefusal = (err) => err instanceof Error && typeof err.message === "string" && err.message.startsWith(GLOBAL_SCOPE_REFUSAL);
/** @param {any} e */
export const isExitStatus = (e) => e?.name === "ExitStatus";

/**
 * Wraps the glue's `safeSetTimeout` and `clearTimeout` (assertions A5-A9 guarantee the exports).
 * @param {any} Module the Emscripten module
 * @param {{ overdueMs?: number, onExitStatus?: (what: string, status: unknown) => void }} [options]
 */
export function installSchedulerHook(Module, options = {}) {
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
   * What the glue's callUserCallback does, for callbacks the host fires itself: run, treat ExitStatus / "unwind" as handled, rethrow anything
   * else, then maybeExit(). A thrown ExitStatus is reported: the runtime exited while a fallback ran (DEC-68).
   * @param {() => unknown} fn
   * @param {string} what
   */
  const callUserCallbackLike = (fn, what) => {
    try {
      return fn();
    } catch (e) {
      if (isExitStatus(e) || e === "unwind") {
        if (isExitStatus(e)) options.onExitStatus?.(what, /** @type {any} */ (e).status);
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
    schedState.lastMonoActivity = performance.now();
    kaPop(); // the +1 the glue made before its setTimeout threw is released now, as the glue releases it at a real fire
    callUserCallbackLike(() => e.func(), "fake-fire");
  };
  fireRescuedReal = (e) => {
    e.state.rescued = true; // the cancelled real timeout will not fire; if it was merely late it must not pop a second time
    kaPop();
    callUserCallbackLike(() => e.func(), "rescued-real");
  };

  globalThis.clearTimeout = (h) => {
    const entry = monoEntries.get(h);
    if (entry) {
      monoEntries.delete(h);
      schedState.lastMonoActivity = performance.now();
      // A fake handle was never a real timer: never pass it to the original clearTimeout.
      if (entry.fake) return;
    }
    return origClear(h);
  };

  /**
   * @param {Function} func
   * @param {number} ms
   */
  Module.safeSetTimeout = (func, ms) => {
    // The timer callback is a named function of dotnet.runtime.js (assertion A1); the background job is a minified local.
    const kind = func.name === "mono_wasm_schedule_timer_tick" ? "timer" : "bg";
    schedState.lastMonoActivity = performance.now();
    schedState.onArm?.();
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
      schedState.lastMonoActivity = performance.now();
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
      handle = `cfwfake${++schedState.fakeHandles}`;
      fake = true;
    }
    monoEntries.set(handle, { kind, func, due: performance.now() + ms, fake, state });
    return handle;
  };
  schedState.overdueMs = options.overdueMs ?? 250;
}

/**
 * Mono timeouts that workerd cancelled never fire and never clear: Mono's "already scheduled" state then stays set and every later
 * async continuation hangs. An overdue entry is therefore run by hand from the current (live) context; a fake entry when it is due. With `force` every pending entry
 * runs now, from the current context: a workflow run that is about to continue takes over the jobs another request armed (they would otherwise run in that request's
 * context, where the run's platform objects cannot be used).
 * @param {boolean} [force]
 */
export function rescueOverdue(force = false) {
  const now = performance.now();
  const overdueMs = schedState.overdueMs;
  for (const [h, e] of monoEntries) {
    if (!force && now - e.due < (e.fake ? 0 : overdueMs)) continue;
    monoEntries.delete(h);
    schedState.rescues++;
    try {
      if (e.fake) fireFake?.(e);
      else fireRescuedReal?.(e);
    } catch {
      // a failing Mono callback is the managed call's problem, not the lock's
    }
  }
}

/** Idle-aware linger (DEC-65): at least one macrotask, then until no Mono entry is pending, at most 200 turns. */
export async function lingerUntilIdle() {
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    rescueOverdue();
    if (monoEntries.size === 0) return;
  }
}

// ---- call-tree accounting (DEC-73): pure functions over a holder, so Node tests can run them ----
/**
 * The lock holder is the root of a tree of logical calls. `logical` counts the calls of the tree that are running (the holder and the calls lent its ticket),
 * `parked` the outbound calls (Durable Object stub calls) that are outstanding. While every logical call is parked the tree runs no managed code, and that
 * time does not count toward the hold timeout.
 * @param {{ logical: number, parked: number, parkedSince: number, parkedMs: number }} holder
 * @param {number} now
 */
export function updateParked(holder, now) {
  const parkedNow = holder.parked >= holder.logical;
  if (parkedNow && holder.parkedSince === 0) holder.parkedSince = now;
  else if (!parkedNow && holder.parkedSince !== 0) {
    holder.parkedMs += now - holder.parkedSince;
    holder.parkedSince = 0;
  }
}

/**
 * Active managed time of a holder: wall time since it took the lock, minus the time its whole tree was parked (including the park in progress).
 * @param {{ since: number, parkedSince: number, parkedMs: number }} holder
 * @param {number} now
 */
export function activeTime(holder, now) {
  return now - holder.since - holder.parkedMs - (holder.parkedSince === 0 ? 0 : now - holder.parkedSince);
}

// ---- lending tokens and park attribution (DEC-73): pure functions, so Node tests can run them ----
/**
 * @typedef {{ id: string, token: string, since: number, seen: number, orphan: boolean, done: boolean, logical: number, outbound: number, parked: number, parkedSince: number, parkedMs: number, releasedAt: number, wfParks: number, resuming: Promise<void> | null, beat: number }} Holder
 */

/** A fresh nonce (128 bits). Called when a holder is created, inside a request: never at module scope. */
export function newNonce() {
  return crypto.randomUUID().replaceAll("-", "");
}

/**
 * Creates the lock holder of an invocation. Its token is `<isolateId>:<holderId>:<nonce>`; only the host and the managed code of this invocation ever see it.
 * @param {string} isolate
 * @param {string} id
 * @param {number} now
 * @param {string} [nonce] a test seam
 * @returns {Holder}
 */
export function newHolder(isolate, id, now, nonce = newNonce()) {
  return { id, token: `${isolate}:${id}:${nonce}`, since: now, seen: now, orphan: false, done: false, logical: 1, outbound: 0, parked: 0, parkedSince: 0, parkedMs: 0, releasedAt: 0, wfParks: 0, resuming: null, beat: 0 };
}

/** Compares two strings without stopping at the first difference. @param {string} a @param {string} b */
function sameText(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * Whether `token` is the token of this holder in this isolate: the isolate id equals ours, it names the holder, and the nonce is the one minted for the holder.
 * Anything else (a forged or stale token, a token of another isolate, a client's header) is not.
 * @param {Holder | null} holder the current holder
 * @param {unknown} token
 * @param {string} isolate this isolate's id
 */
export function isHolderToken(holder, token, isolate) {
  if (!holder || holder.done || typeof token !== "string" || token.length > 200) return false;
  const parts = token.split(":");
  if (parts.length !== 3 || parts[2].length < 16) return false;
  return sameText(parts[0], isolate) && sameText(parts[1], holder.id) && sameText(token, holder.token);
}

/**
 * A call may be lent the holder's ticket only when its parent token is the current holder's AND the holder has an outstanding outbound call (it is waiting for
 * exactly the call that arrives, so nothing else can run managed code).
 * @param {Holder | null} holder @param {unknown} token @param {string} isolate @param {boolean} [disabled]
 */
export function canLendTo(holder, token, isolate, disabled = false) {
  return !disabled && holder !== null && holder.outbound > 0 && isHolderToken(holder, token, isolate);
}

/**
 * Starts the park of an outbound call. The caller proves who it is with the invocation token its managed code passed: only the current holder's own token parks
 * the holder (and is forwarded to the callee as its parent); an unlocked caller (a synchronous handler, work after the lock was released) parks nothing and
 * forwards no token. A park of an outbound call counts as parked time only for `capMs`: after that the time is active again (the hold timeout, the suspect state
 * and the recycle apply); a `capMs` of 0 or less never caps (Workflow steps, P4). `outbound`, which lending needs, keeps counting until the call ends.
 * @param {Holder | null} holder the current holder
 * @param {unknown} token the invocation token passed by managed code
 * @param {string} isolate
 * @param {{ capMs: number, onCap?: () => void, now?: () => number, setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (t: any) => void }} options
 * @returns {{ token: string, end: () => void } | null}
 */
export function beginPark(holder, token, isolate, { capMs, onCap = () => {}, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!holder || !isHolderToken(holder, token, isolate)) return null;
  holder.outbound++;
  holder.parked++;
  updateParked(holder, now());
  let counted = true;
  let timer = null;
  if (capMs > 0) {
    timer = setTimer(() => {
      timer = null;
      if (!counted) return;
      counted = false;
      holder.parked--;
      updateParked(holder, now());
      onCap();
    }, capMs);
  }
  let ended = false;
  return {
    token: holder.token,
    end() {
      if (ended) return;
      ended = true;
      if (timer !== null) clearTimer(timer);
      holder.outbound--;
      if (counted) holder.parked--;
      updateParked(holder, now());
    },
  };
}
