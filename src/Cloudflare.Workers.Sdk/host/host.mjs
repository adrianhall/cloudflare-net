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

/** @type {{ id: string | undefined, startError: string | undefined, hog: unknown, started: boolean }} */
const isolate = { id: undefined, startError: undefined, hog: undefined, started: false };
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
  if (testHooks.failStarts > 0) {
    testHooks.failStarts--;
    throw new Error("injected runtime start failure (test hook)");
  }
  for (const flag of testHooks.experiment) if (/^gc\d+$/.test(flag)) nursery = Number(flag.slice(2)); // experiment: gc<N> = nursery of N MiB, gc0 = the runtime's default
  /*@cfw:test-hooks-end*/
  let builder = dotnet.withConfig(bootConfig).withDiagnosticTracing(false);
  if (nursery > 0) builder = builder.withEnvironmentVariable("MONO_GC_PARAMS", `nursery-size=${nursery}m`); // 0 = the runtime's own default
  const api = await builder.create();
  api.setModuleImports("cfw", {
    ...trackImports({ ...hostImports, ...durableObjectImports, doRpcStart: parking(stubCalls.doRpcStart), doFetchStart: parking(stubCalls.doFetchStart), serviceFetchStart: parking(stubCalls.serviceFetchStart), wfClient: workflowClient }),
    wfStep: workflowParking((/** @type {string | null} */ parent, /** @type {number} */ stepHandle, /** @type {string} */ op, /** @type {string} */ name, /** @type {string} */ argsJson, /** @type {number} */ callbackId) => workflowStepCall(parent, stepHandle, op, name, argsJson, callbackId)),
  });
  // Before managed code runs (runMain loads the user assembly, whose module initializer registers the dispatcher).
  if (!experiment("nosched")) installSchedulerHook(api.Module, { onExitStatus: (what, status) => console.error(JSON.stringify({ cfw: "exit-status-from-fallback", what, status, isolate: isolateId() })) });
  const assemblyExports = await api.getAssemblyExports("Cloudflare.Workers");
  await api.runMain();
  isolate.startError = undefined; // a successful retry returns runtimeState() to ok
  isolate.started = true;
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
const peaks = { maxQueue: 0, acquisitions: 0, fifoViolations: 0, lastTicket: 0, active: 0, maxActive: 0, lendings: 0, maxNest: 0, parks: 0, refusedParks: 0, cappedParks: 0, lastParkedMs: 0, wfParks: 0, wfResumes: 0, wfReparks: 0, refusedLends: 0, wfKept: 0, parkedWithMono: 0, parkedWithImports: 0, armedWhileReleased: 0, keptWithMono: 0, keptWithImports: 0, wfAborted: 0, maxResumeWaitMs: 0 };

/*@cfw:test-hooks-start*/
/**
 * Seam for the guarded test-hook module (host-test-hooks.mjs). cfw-stage strips this whole marked region (and its use below) unless the build
 * has CloudflareTestHooks=true; cfw-scan and verify-stamp refuse a non-test folder that still carries a marker (CFW2014).
 */
export const testHooks = { failStarts: 0, poison: "", recycleChunks: 0, disableLock: false, disableLending: false, lockTimeoutMs: 0, holdTimeoutMs: 0, outboundParkCapMs: 0, experiment: new Set(), grants: /** @type {string[]} */ ([]) };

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

/** The memoised runtime promise (undefined before the first start), for the memory probe of the test hooks. */
export function testRuntimePromise() {
  return runtimePromise;
}

/** Marks the runtime suspect (or clears the mark), to test that a parked workflow run is never resumed in it. @param {boolean} on */
export function testSetSuspect(on) {
  lockState.suspect = on ? { reason: "test hook" } : null;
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
  Object.assign(peaks, { maxQueue: 0, acquisitions: 0, fifoViolations: 0, lastTicket: 0, maxActive: 0, lendings: 0, maxNest: 0, parks: 0, refusedParks: 0, cappedParks: 0, lastParkedMs: 0, wfParks: 0, wfResumes: 0, wfReparks: 0, refusedLends: 0, wfKept: 0, parkedWithMono: 0, parkedWithImports: 0, armedWhileReleased: 0, keptWithMono: 0, keptWithImports: 0, wfAborted: 0, maxResumeWaitMs: 0 });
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

// ---- workflow parks (DEC-73, P4) ----
// A workflow run that waits on a platform `step.*` call has no managed code running. If NOTHING else of the isolate's managed side is in flight, nothing in it can be
// interleaved with another call, and the run RELEASES the lock for the wait (a sleep can last days; keeping the lock would queue every unrelated request behind it) and
// takes it back, at the head of the FIFO and without a timeout, before its managed continuation resumes. "Nothing else in flight" is checked after the managed code has
// yielded: no Mono timer or job pending (`monoEntries`: timers cannot be attributed to a run, so any pending entry counts) and no host import other than a step call
// outstanding (fetch, D1, KV, queue, Durable Object: `pendingImports`). Otherwise the run KEEPS the lock while it is parked and lends it to its own step callbacks (the
// lending of DEC-73 for outbound calls: the park is accounted like one, uncapped). Resuming never runs managed code in a runtime that is suspect, dead or recycled: the
// platform-facing `run()` promise is rejected instead, so the platform replays the run on a fresh isolate. Nothing polls while the run is parked: it awaits the platform
// promise directly, so the isolate can hibernate.
/** Holders whose run released the lock for a step wait, by token. Pruned when the run ends and by a TTL (a run the platform abandoned never ends here). @type {Map<string, Holder>} */
const suspendedRuns = new Map();
/** How long a released run is remembered: an isolate does not live that long, so an older entry belongs to a run the platform abandoned. */
const SUSPENDED_TTL_MS = 24 * 60 * 60 * 1000;
/** The platform-facing `run()` of each workflow run that can be aborted, by token. @type {Map<string, (reason: Error) => void>} */
const runAborts = new Map();
/** Host imports other than step calls that have not settled: a run with any of them in flight is not quiescent. */
let pendingImports = 0;

/**
 * Counts the host imports that return a promise while they are outstanding.
 * @param {Record<string, Function>} imports
 * @returns {Record<string, Function>}
 */
function trackImports(imports) {
  /** @type {Record<string, Function>} */
  const out = {};
  for (const [name, fn] of Object.entries(imports)) {
    out[name] = (/** @type {any[]} */ ...args) => {
      const result = fn(...args);
      if (result && typeof result.then === "function") {
        noteArming(args[0]);
        pendingImports++;
        result.then(() => void pendingImports--, () => void pendingImports--);
      }
      return result;
    };
  }
  return out;
}

/**
 * Counts managed work armed while a workflow run is released that can only be the released run's: an import started with a released run's own invocation token (exact),
 * or a Mono timer or job armed (or an import started) while nobody holds the lock, no call is queued, no synchronous call is running and no call is in flight except the
 * released runs themselves. Arming under another holder's lock, or in the hand-off between two calls (a ticket is queued), is that call's and is not counted: timers carry
 * no owner, so this is the narrowest condition that does not count the tails of finished calls. The quiescence rule keeps it at 0; the workerd tests assert it.
 * @param {unknown} [token] the invocation token an import was called with
 */
let syncUnlocked = 0;
function noteArming(token) {
  if (suspendedRuns.size === 0 || syncUnlocked > 0) return;
  if (typeof token === "string" && suspendedRuns.has(token)) peaks.armedWhileReleased++;
  else if (lockState.held === null && lockState.queue.length === 0 && peaks.active <= suspendedRuns.size) peaks.armedWhileReleased++;
}
schedState.onArm = () => noteArming();

/** Whether the isolate's managed side is idle apart from a parked run. */
const quiescent = () => monoEntries.size === 0 && pendingImports === 0;

/** Whether the runtime can still run managed code. */
const runtimeUsable = () => !lockState.suspect && !lockState.dead && !lockState.recycled;

/**
 * Registers the way to reject the platform-facing `run()` of a workflow run (see `workflowParking`); the entry removes it when the run ends.
 * @param {string} token @param {(reason: Error) => void} reject
 */
export function registerRunAbort(token, reject) {
  runAborts.set(token, reject);
}

/** @param {string} token */
export function clearRunAbort(token) {
  runAborts.delete(token);
  suspendedRuns.delete(token);
}

/**
 * Wraps a platform `step.*` import. Managed code passes its invocation token first; only the lock holder's own token parks (or releases), an unlocked caller just waits.
 * The wrapped function receives the validated token (the parent of the step's callbacks) first.
 * @template {any[]} A
 * @param {(parentToken: string | null, ...args: A) => Promise<string>} fn
 * @returns {(invocationToken: string | null, ...args: A) => Promise<string>}
 */
function workflowParking(fn) {
  return async (invocationToken, ...args) => {
    let h = lockState.held && isHolderToken(lockState.held, invocationToken, isolateId()) ? lockState.held : null;
    if (!h && typeof invocationToken === "string") {
      h = suspendedRuns.get(invocationToken) ?? null; // another step of the same run already released the lock
      // Exact, unlike the timer heuristic: the token is the run's own, so this is managed code of a RELEASED run issuing a step call without the lock (another call holds it, or nobody).
      // The quiescence rule makes this impossible: a released run has no timer, import or continuation that could run.
      if (h && !h.done) peaks.armedWhileReleased++;
    }
    if (!h || h.done) {
      if (invocationToken) peaks.refusedParks++;
      return await fn(null, ...args);
    }
    const park = beginPark(h, h.token, isolateId(), { capMs: 0 }); // accounted like an outbound park, uncapped: not held time, and what lets the callbacks be lent
    h.wfParks++;
    peaks.wfParks++;
    let settled = false;
    const call = fn(h.token, ...args)
      .finally(() => void h.wfParks--)
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    void call.then(() => void (settled = true));
    // The managed code that made the call has NOT yielded yet: whatever it does in the same synchronous stretch (arm a Task.Delay, start a fetch, `WhenAll(step.DoAsync, Other())`)
    // happens after this point. So the run always yields one macrotask first, which lets that stretch finish and Mono arm its post-yield bookkeeping, and only then looks at
    // the isolate. If it is not idle yet, a bounded wait (about 100 ms) lets short timers and imports drain, and it looks again. This happens once, before the park: nothing
    // polls while the run is parked.
    if (lockState.held === h) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      let idle = quiescent();
      for (let i = 0; !idle && !settled && i < 50; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        rescueOverdue();
        idle = quiescent();
      }
      if (lockState.held === h && !settled) {
        if (idle) releaseForPark(h);
        else {
          peaks.wfKept++;
          if (monoEntries.size > 0) peaks.keptWithMono++;
          if (pendingImports > 0) peaks.keptWithImports++;
        }
      }
    }
    const result = await call;
    try {
      await resumeAfterPark(h);
    } catch (e) {
      abortRun(h, e);
      return await new Promise(() => {}); // managed code is never resumed in an unusable runtime; the platform replays the run
    }
    park?.end();
    if (h.wfParks === 0) suspendedRuns.delete(h.token);
    else reparkWhenIdle(h, 0);
    if ("error" in result) throw result.error;
    return result.value;
  };
}

/** @param {Holder} h */
function releaseForPark(h) {
  const now = performance.now();
  // The rule of the release is quiescence; these two counters stay 0 unless the rule is broken (asserted by the workerd tests).
  if (monoEntries.size > 0) peaks.parkedWithMono++;
  if (pendingImports > 0) peaks.parkedWithImports++;
  h.releasedAt = now;
  lockState.held = null;
  suspendedRuns.set(h.token, h);
  for (const [token, run] of suspendedRuns) {
    if (now - run.releasedAt <= SUSPENDED_TTL_MS) continue;
    suspendedRuns.delete(token);
    runAborts.delete(token); // pruned together: both belong to a run the platform abandoned
  }
}

/**
 * Takes the lock back for a run that released it: at the head of the FIFO, with no timeout. In a runtime that is suspect, dead or recycled it throws instead, and the
 * caller must not run managed code.
 * @param {Holder} h
 */
async function resumeAfterPark(h) {
  if (!runtimeUsable()) throw new CfwError(503, lockState.dead ? "runtime-dead" : "runtime-suspect", "the .NET runtime of this isolate cannot run the parked workflow run");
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
  if (!runtimeUsable()) throw new CfwError(503, "runtime-suspect", "the .NET runtime of this isolate became unusable while the workflow run waited for the lock");
  // Mono's pending jobs of finished calls belong to their own contexts: the managed continuation must not hook onto one of them (it would run in that request's context,
  // where this run's platform objects cannot be used). The run waits until they are gone; the overdue ones are fired by the lock's ordinary rescue, nothing is forced.
  // Giving up after ~400 ms and resuming is safe: this run holds the lock now, so no managed call of another request is running, and released runs are quiescent by the
  // release rule, so a remaining entry cannot belong to one of them. It is the leftover of a call that has finished, and the continuation only has to avoid hooking onto it.
  for (let i = 0; i < 200 && monoEntries.size > 0; i++) {
    rescueOverdue();
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/**
 * Another step of the run is still outstanding: once the managed continuation has yielded and the isolate is quiescent the run lets the lock go again. If that does
 * not happen in time the run keeps the lock (its callbacks are lent it).
 * @param {Holder} h @param {number} attempt
 */
function reparkWhenIdle(h, attempt) {
  setTimeout(() => {
    if (lockState.held !== h || h.wfParks === 0 || h.done) return;
    if (!quiescent()) {
      if (attempt < 100) reparkWhenIdle(h, attempt + 1);
      else peaks.wfKept++;
      return;
    }
    peaks.wfReparks++;
    releaseForPark(h);
  }, 2);
}

/**
 * Rejects the platform-facing `run()` of a run that cannot be resumed (marked `retryable`; `cf dev` fails the instance with this error, whether the deployed engine replays
 * the run on a fresh isolate is not observable from here: IMP-65). The managed run is abandoned and never continued.
 * @param {Holder} h @param {unknown} cause
 */
function abortRun(h, cause) {
  peaks.wfAborted++;
  suspendedRuns.delete(h.token);
  const reject = runAborts.get(h.token);
  runAborts.delete(h.token);
  reject?.(Object.assign(new Error(`CFW:workflow-run-aborted: the .NET runtime cannot resume the run (${String(/** @type {any} */ (cause)?.message ?? cause)}); the run is not resumed in this isolate`), { retryable: true }));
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
  // A workflow run that takes its lock back goes to the head of the queue: it is not starved by the requests that arrived while it waited, and it never times out.
  if (resume) lockState.queue.unshift(ticket);
  else lockState.queue.push(ticket);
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
          resume.seen = now;
          resume.orphan = false;
          lockState.held = resume;
          peaks.maxResumeWaitMs = Math.max(peaks.maxResumeWaitMs, Math.round(now - ticket.t0));
        } else lockState.held = newHolder(isolateId(), id, now);
        /*@cfw:test-hooks-start*/
        testHooks.grants.push(id);
        if (testHooks.grants.length > 500) testHooks.grants.shift();
        /*@cfw:test-hooks-end*/
        peaks.acquisitions++;
        // A resuming workflow run jumps the queue on purpose (it was already served once); only the ordinary tickets are checked against each other.
        if (!resume) {
          if (ticket.n < peaks.lastTicket) peaks.fifoViolations++;
          peaks.lastTicket = ticket.n;
        }
        return ticket;
      }
      if (!resume && now - ticket.t0 > lockTimeout()) {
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
  let chunks = 40;
  /*@cfw:test-hooks-start*/
  if (testHooks.recycleChunks > 0) chunks = testHooks.recycleChunks; // local tests: do not allocate 640 MiB of JS memory
  /*@cfw:test-hooks-end*/
  for (let i = 0; i < chunks; i++) hog.push(new Uint8Array(16 * 1024 * 1024).fill(1)); // about 640 MiB of JS memory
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
    /*@cfw:test-hooks-start*/
    // WT-DEAD-RUNTIME: the next managed call of the chosen entry kind fails the way a fatal runtime exit does (the text DEC-68 recognises).
    if (testHooks.poison && (testHooks.poison === "any" || testHooks.poison === (ctxLike ? ("storage" in ctxLike ? "do" : "worker") : "step"))) {
      testHooks.poison = "";
      throw new Error("Program terminated with exit(1) (injected by the test hook)");
    }
    /*@cfw:test-hooks-end*/
    async = typeof isAsync === "function" ? isAsync(rt.exports) : isAsync;
    if (!async) {
      // A synchronous call runs to its end without the lock (it cannot yield): whatever it arms is its own, not a released run's.
      syncUnlocked++;
      let result;
      try {
        result = call(rt.exports, null);
      } finally {
        syncUnlocked--;
      }
      return await result;
    }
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
        if (parent && !suspendedRuns.has(parent)) peaks.refusedLends++; // a call that names a parent but cannot be lent the ticket (a forged or stale tag, another isolate, no parked holder) queues like any other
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
  return { build: buildInfo.sha, state: runtimeState(), started: isolate.started, startError: isolate.startError ?? null, dead: lockState.dead, recycled: lockState.recycled, rescues: schedState.rescues, lockTimeouts: lockState.lockTimeouts, holdTimeouts: lockState.holdTimeouts, orphans: lockState.orphans, queued: lockState.queue.length, ...peaks };
}
