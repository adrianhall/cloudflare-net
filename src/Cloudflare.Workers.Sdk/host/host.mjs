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
import { durableObjectImports, hostImports, stubCalls, workflowClient, workflowStepCall } from "./host-imports.mjs";
import { activeTime, beginPark, canLendTo, installSchedulerHook, isExitStatus, isHolderToken, lingerUntilIdle, monoEntries, newHolder, rescueOverdue, schedState, updateParked } from "./host-scheduler.mjs";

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
  let nursery = config.gcNurseryMB;
  /*@cfw:test-hooks-start*/
  for (const flag of testHooks.experiment) if (/^gc\d+$/.test(flag)) nursery = Number(flag.slice(2)); // experiment: gc<N> = nursery of N MiB, gc0 = the runtime's default
  /*@cfw:test-hooks-end*/
  let builder = dotnet.withConfig(bootConfig).withDiagnosticTracing(false);
  if (nursery > 0) builder = builder.withEnvironmentVariable("MONO_GC_PARAMS", `nursery-size=${nursery}m`); // 0 = the runtime's own default
  const api = await builder.create();
  api.setModuleImports("cfw", {
    ...hostImports,
    ...durableObjectImports,
    doRpcStart: parking(stubCalls.doRpcStart),
    doFetchStart: parking(stubCalls.doFetchStart),
    wfStep: workflowParking((/** @type {number} */ stepHandle, /** @type {string} */ op, /** @type {string} */ name, /** @type {string} */ argsJson, /** @type {number} */ callbackId) => workflowStepCall(stepHandle, op, name, argsJson, callbackId)),
    wfClient: workflowClient,
  });
  // Before managed code runs (runMain loads the user assembly, whose module initializer registers the dispatcher).
  if (!experiment("nosched")) installSchedulerHook(api.Module, { onExitStatus: (what, status) => console.error(JSON.stringify({ cfw: "exit-status-from-fallback", what, status, isolate: isolateId() })) });
  const assemblyExports = await api.getAssemblyExports("Cloudflare.Workers");
  await api.runMain();
  isolate.startError = undefined; // a successful retry returns runtimeState() to ok
  console.log(JSON.stringify({ level: "info", msg: "dotnet.started", category: "Cloudflare.Workers.Host", props: { aot: config.aot, build: buildInfo.sha } }));
  return { api, exports: assemblyExports.Cloudflare.Workers.Internal.Entry };
}

// ---- per-isolate FIFO call lock (mutexfifo, DEC-69) ----
/**
 * @typedef {{ id: string, n: number, t0: number, seen: number, lastPoll: number, hbHolder: Holder | null, hbSeen: number, silentMs: number, gone: boolean, dropped: boolean }} Ticket
 * @typedef {import("./host-scheduler.mjs").Holder} Holder
 */
/** @type {{ held: Holder | null, queue: Ticket[], seq: number, suspect: { reason: string } | null, dead: boolean, recycled: boolean, lockTimeouts: number, holdTimeouts: number, orphans: number }} */
const lockState = { held: null, queue: [], seq: 0, suspect: null, dead: false, recycled: false, lockTimeouts: 0, holdTimeouts: 0, orphans: 0 };
// Counters the lock summary reports (and the workerd tests assert on): the deepest queue, acquisitions, tickets granted out of order,
// and the number of async managed calls in flight (always <= 1 while the lock is on).
const peaks = { maxQueue: 0, acquisitions: 0, fifoViolations: 0, lastTicket: 0, active: 0, maxActive: 0, lendings: 0, maxNest: 0, parks: 0, refusedParks: 0, cappedParks: 0, lastParkedMs: 0, wfParks: 0, wfResumes: 0, wfReparks: 0, refusedLends: 0 };

/*@cfw:test-hooks-start*/
/**
 * Seam for the guarded test-hook module (host-test-hooks.mjs). cfw-stage strips this whole marked region (and its use below) unless the build
 * has CloudflareTestHooks=true; cfw-scan and verify-stamp refuse a non-test folder that still carries a marker (CFW2014).
 */
export const testHooks = { disableLock: false, disableLending: false, lockTimeoutMs: 0, holdTimeoutMs: 0, outboundParkCapMs: 0, experiment: new Set() };

/**
 * Cold-start experiments (IMP-54 diagnosis): a Durable Object whose name is `exp-<flag>[+<flag>…]-…` runs its isolate with those host features off. Flags:
 * nosched (no scheduler fallback hook), nolinger (no idle-aware linger), nobeat (no holder heartbeat), nolock (no call lock), noinit (no InitObjectAsync call), norpc (no managed call at all), jssql (run one SQL statement in JavaScript first), nocall (create and init, no method call), gc<N> (nursery of N MiB, gc0 = the runtime's default).
 * @param {unknown} name
 */
export function setExperiment(name) {
  const m = /(?:^|[^a-z])exp-([a-z+]+)-/.exec(String(name ?? ""));
  testHooks.experiment = new Set(m ? m[1].split("+") : []);
  console.log(JSON.stringify({ level: "info", msg: "cfw.experiment", category: "Cloudflare.Workers.Host", props: { flags: [...testHooks.experiment] } }));
}
/*@cfw:test-hooks-end*/

/*@cfw:test-hooks-start*/
/** The current lock holder's id and this isolate's id (the token's nonce is never exposed): the forged-token tests build a plausible guess from them. */
export function testHolder() {
  return { id: lockState.held?.id ?? null, isolate: isolateId() };
}
/*@cfw:test-hooks-end*/

/**
 * Whether a cold-start experiment flag is set. Always false in a production build: the flags exist only in a test-hooks build.
 * @param {string} flag
 */
export function experiment(flag) {
  let on = false;
  /*@cfw:test-hooks-start*/
  on = testHooks.experiment.has(flag);
  /*@cfw:test-hooks-end*/
  return on;
}

/** Resets the peak counters (test hooks). */
export function resetPeaks() {
  Object.assign(peaks, { maxQueue: 0, acquisitions: 0, fifoViolations: 0, lastTicket: 0, maxActive: 0, lendings: 0, maxNest: 0, parks: 0, refusedParks: 0, cappedParks: 0, lastParkedMs: 0, wfParks: 0, wfResumes: 0, wfReparks: 0, refusedLends: 0 });
}
const sleep1 = () => new Promise((resolve) => setTimeout(resolve, 1));

/** The lock timeout; a test-hooks build may shorten it to make the no-lending negative control quick. */
function lockTimeout() {
  let ms = config.lockTimeoutMs;
  /*@cfw:test-hooks-start*/
  if (testHooks.lockTimeoutMs > 0) ms = testHooks.lockTimeoutMs;
  /*@cfw:test-hooks-end*/
  return ms;
}

/** The hold timeout; a test-hooks build may shorten it to show that parked time does not count. */
function holdTimeout() {
  let ms = config.holdTimeoutMs;
  /*@cfw:test-hooks-start*/
  if (testHooks.holdTimeoutMs > 0) ms = testHooks.holdTimeoutMs;
  /*@cfw:test-hooks-end*/
  return ms;
}

/** Whether lock lending is switched off (only a test-hooks build can: the negative control of WT-ASYNC-NEST). */
function lendingDisabled() {
  let off = false;
  /*@cfw:test-hooks-start*/
  off = testHooks.disableLending;
  /*@cfw:test-hooks-end*/
  return off;
}

// ---- logical-call tree, lending and parking (DEC-73) ----
// The lock belongs to a tree of logical calls: the holder (the root) and the calls that run under a ticket lent by it. A call is lent the ticket only when it
// names the holder as its parent (the host tags every outbound DO call with the holder's id) AND the tree has an outstanding outbound call: the holder is
// then parked waiting for exactly the call that arrives, so nothing else can be running managed code. Calls of other requests have no such parent and
// queue as before. While every logical call of the tree is parked on an outbound call, the parked time does not count toward the hold timeout.
/** @param {Holder} h */
function updateParkState(h) {
  updateParked(h, performance.now());
}

/** Active managed time of a holder. @param {Holder} h @param {number} now */
const activeMs = (h, now) => activeTime(h, now);

/**
 * Whether a call naming `parent` is lent the holder's ticket: the parent must be the current holder's token (isolate, holder, nonce), the holder must be parked on an
 * outbound call, and lending must not be switched off. @param {unknown} parent @returns {boolean}
 */
function canLend(parent) {
  return canLendTo(lockState.held, parent, isolateId(), lendingDisabled());
}

/**
 * The cap on a park of an outbound call (CloudflareMaxOutboundParkMs): past it the parked time counts as active again. A test-hooks build may shorten it.
 * Workflow `step.*` parks are not capped (P4) and do not use this.
 */
function outboundParkCap() {
  let ms = config.maxOutboundParkMs;
  /*@cfw:test-hooks-start*/
  if (testHooks.outboundParkCapMs > 0) ms = testHooks.outboundParkCapMs;
  /*@cfw:test-hooks-end*/
  return ms;
}

/**
 * Wraps an outbound import that can re-enter this isolate (a Durable Object stub call). Managed code passes the token of its invocation as the first argument;
 * only when it is the current lock holder's token is the holder parked while the call is outstanding and the callee told the holder's token. A call from an
 * unlocked context (a synchronous handler, work after the lock was released) parks nothing and sends the callee no token. The wrapped function receives the
 * validated token (or null) first; the .NET-visible signature carries the invocation token and nothing else new.
 * @template {any[]} A
 * @template R
 * @param {(token: string | null, ...args: A) => Promise<R>} fn
 * @returns {(invocationToken: string | null, ...args: A) => Promise<R>}
 */
function parking(fn) {
  return async (invocationToken, ...args) => {
    const park = beginPark(lockState.held, invocationToken, isolateId(), { capMs: outboundParkCap(), onCap: () => void peaks.cappedParks++ });
    if (park) peaks.parks++;
    else if (invocationToken) peaks.refusedParks++; // a token that is not the current holder's: work that outlived its lock, or a stale or forged token
    try {
      return await fn(park ? park.token : null, ...args);
    } finally {
      park?.end();
    }
  };
}

// ---- workflow parks (DEC-73, P4; planned → actual: the run releases its ticket instead of lending it) ----
// A workflow run that waits on a platform `step.*` call runs no managed code: nothing in it can be interleaved with another call. Instead of keeping the lock
// (which would queue every unrelated request behind a sleep that can last days), the run RELEASES the lock for the wait and takes it again, in FIFO order and
// before its managed continuation resumes (the import's promise is only settled after that). The wait is not held time, so the hold timeout never counts it and it
// is not capped. The run's step callbacks are ordinary calls that take the lock like any other. After a resume the lock is let go again as soon as the managed
// code has yielded while another step of the same run is still outstanding (`Task.WhenAll` of steps), so a callback never waits behind its own run.
/** Holders whose run released the lock for a step wait, by token. @type {Map<string, Holder>} */
const suspendedRuns = new Map();

/**
 * Wraps a platform `step.*` import. Managed code passes its invocation token first; only the lock holder's own token releases the lock, an unlocked caller just waits.
 * @template {any[]} A
 * @param {(...args: A) => Promise<string>} fn
 * @returns {(invocationToken: string | null, ...args: A) => Promise<string>}
 */
function workflowParking(fn) {
  return async (invocationToken, ...args) => {
    let h = lockState.held && isHolderToken(lockState.held, invocationToken, isolateId()) ? lockState.held : null;
    if (!h && typeof invocationToken === "string") h = suspendedRuns.get(invocationToken) ?? null; // another step of the same run already released the lock
    if (!h || h.done) {
      if (invocationToken) peaks.refusedParks++;
      return await fn(...args);
    }
    h.wfParks++;
    peaks.wfParks++;
    if (lockState.held === h) releaseForPark(h);
    try {
      return await inOwnContext(fn(...args));
    } finally {
      h.wfParks--;
      await resumeAfterPark(h);
      rescueOverdue(true); // the managed continuation now starts in this request's context, not in one that armed Mono's pending job
    }
  };
}

/**
 * Settles a platform promise IN THE REQUEST CONTEXT THAT AWAITS IT. The platform settles a `step.waitForEvent` or `step.sleep` promise from whatever request caused it (the
 * request that sends the event), and the code after an `await` then runs in that request's context: the managed continuation would call `step.do` with a stub of
 * another request ("Cannot perform I/O on behalf of a different request"), and Mono's jobs would be armed in a context that ends at once. Timers fire in the context that
 * armed them, so the caller waits on its own short timers (1 ms growing to 25 ms) until the promise has settled: only then does it continue, and it continues in its own context.
 * @template T @param {Promise<T>} promise @returns {Promise<T>}
 */
async function inOwnContext(promise) {
  let settled = false;
  promise.then(() => void (settled = true), () => void (settled = true));
  for (let wait = 1; !settled; wait = Math.min(wait * 2, 25)) await new Promise((resolve) => setTimeout(resolve, wait));
  return await promise;
}

/** @param {Holder} h */
function releaseForPark(h) {
  h.releasedAt = performance.now();
  lockState.held = null;
  suspendedRuns.set(h.token, h);
}

/** @param {Holder} h */
async function resumeAfterPark(h) {
  if (lockState.held !== h) {
    h.resuming ??= (async () => {
      await acquire(h.id, undefined, undefined, h);
      peaks.wfResumes++;
      startHeartbeat(h);
    })().finally(() => {
      h.resuming = null;
    });
    await h.resuming;
  }
  if (h.wfParks === 0) suspendedRuns.delete(h.token);
  else reparkWhenIdle(h, 0);
}

/** Another step of the run is still outstanding: once the managed continuation has yielded (Mono has no timer pending) the run lets the lock go again. @param {Holder} h @param {number} attempt */
function reparkWhenIdle(h, attempt) {
  setTimeout(() => {
    if (lockState.held !== h || h.wfParks === 0 || h.done) return;
    if (monoEntries.size > 0 && attempt < 100) return reparkWhenIdle(h, attempt + 1);
    peaks.wfReparks++;
    releaseForPark(h);
  }, 2);
}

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
 * @param {string | undefined} [parent] the logical call this one was made from, when it was made from the lock holder's tree
 * @param {Holder} [resume] a workflow run that released the lock for a step wait and takes it back: the same holder (and token) is installed again
 */
async function acquire(id, signal, parent, resume) {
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
      if (lockState.held && activeMs(lockState.held, now) > holdTimeout()) {
        lockState.holdTimeouts++;
        markSuspect(`holder ${lockState.held.id} held the lock longer than ${holdTimeout()} ms`);
        continue;
      }
      if (!lockState.held && lockState.queue[0] === ticket) {
        lockState.queue.shift();
        if (resume) {
          resume.parkedMs += now - resume.releasedAt; // the wait was not held time
          resume.seen = now;
          resume.orphan = false;
          lockState.held = resume;
        } else lockState.held = newHolder(isolateId(), id, now);
        peaks.acquisitions++;
        if (ticket.n < peaks.lastTicket) peaks.fifoViolations++;
        peaks.lastTicket = ticket.n;
        return ticket;
      }
      if (now - ticket.t0 > lockTimeout()) {
        removeTicket(ticket);
        lockState.lockTimeouts++;
        // A call made from the holder's own tree that could not be lent the ticket is a re-entry (DEC-73 fallback), not an ordinary wait.
        if (parent && isHolderToken(lockState.held, parent, isolateId())) throw new CfwError(503, "lock-reentry", `a call made from a call that holds the .NET runtime lock waited longer than ${lockTimeout()} ms; lock lending is off or the call is not nested`);
        throw new CfwError(503, "lock-timeout", `waited longer than ${lockTimeout()} ms for the .NET runtime lock`);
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
    peaks.lastParkedMs = Math.round(lockState.held.parkedMs); // the parked time the holder was credited with (a capped park is credited only up to the cap)
    lockState.held = null;
  }
}

/**
 * Runs in the holder's own request context while its managed call is in flight: keeps the context busy (it can never look idle to
 * workerd, whatever Mono arms) and proves liveness. When the context is cancelled the loop stops and waiters see the heartbeat go stale.
 * @param {Holder} holder
 */
function startHeartbeat(holder) {
  const mine = ++holder.beat;
  const beat = () => {
    if (holder.done || lockState.held !== holder || holder.beat !== mine) return;
    const now = performance.now();
    holder.seen = now;
    rescueOverdue();
    if (activeMs(holder, now) > holdTimeout()) return;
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
 * `call` receives the invocation token (the lock holder's, also for a call lent its ticket; null when the call holds no lock): managed code passes it back on outbound
 * imports that can park the holder. `parent` is the token an inbound call names as its caller; it is validated by `canLend`, never trusted.
 * @param {{ id: string, ctxLike?: CtxLike, isAsync: boolean | ((exports: any) => boolean), call: (exports: any, token: string | null) => T | Promise<T>, signal?: AbortSignal, parent?: string }} options
 * @returns {Promise<T>}
 */
export async function run({ id, ctxLike, isAsync, call, signal, parent }) {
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
    if (!async) return await call(rt.exports, null);
    let locked = true;
    /*@cfw:test-hooks-start*/
    locked = !testHooks.disableLock && !testHooks.experiment.has("nolock");
    /*@cfw:test-hooks-end*/
    /** @type {Holder | null} */
    let tree = null; // set when this call runs under a ticket lent by the holder it was made from (DEC-73)
    /** @type {Holder | null} */
    let owner = null; // the holder this call took the lock as: a workflow run may have released the lock again by the time the managed call first yields
    if (locked) {
      if (parent && canLend(parent)) {
        tree = /** @type {Holder} */ (lockState.held);
        tree.logical++;
        updateParkState(tree);
        peaks.lendings++;
        peaks.maxNest = Math.max(peaks.maxNest, tree.logical);
      } else {
        if (parent) peaks.refusedLends++; // a call that names a parent but cannot be lent the ticket (a forged or stale tag, another isolate, no parked holder) queues like any other
        try {
          await acquire(id, signal, parent);
          owner = lockState.held;
        } catch (e) {
          needRecycle = !!lockState.suspect;
          throw e;
        }
      }
    }
    const endLogical = () => {
      if (tree) {
        tree.logical--;
        updateParkState(tree);
        tree = null;
      }
    };
    peaks.maxActive = Math.max(peaks.maxActive, ++peaks.active);
    /** @type {Promise<T>} */
    let p;
    try {
      p = Promise.resolve(call(rt.exports, locked ? (tree ?? /** @type {Holder} */ (owner)).token : null));
    } catch (e) {
      peaks.active--;
      if (locked) tree ? endLogical() : releaseLock(id);
      throw e;
    }
    if (locked && !tree) {
      if (!experiment("nobeat") && owner) startHeartbeat(owner);
      p.then(() => releaseLock(id), () => releaseLock(id)); // fast path; if the request was cancelled this never runs (the orphan rule covers it)
    }
    try {
      return await p;
    } finally {
      peaks.active--;
      if (locked) tree ? endLogical() : releaseLock(id);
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
    if (async && !experiment("nolinger")) ctxLike?.waitUntil(lingerUntilIdle());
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
