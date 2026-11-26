// The scheduler fallback of the host (DEC-69): clearTimeout for fake and real handles, the global-scope refusal, rescue, linger.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test } from "node:test";
import { hostDir } from "./support.mjs";

const scheduler = await import(pathToFileURL(join(hostDir, "host-scheduler.mjs")).href);

/** @type {typeof globalThis.clearTimeout} */
const realClear = globalThis.clearTimeout;
/** @type {unknown[]} */
let originalClearCalls;

function fakeModule({ refuse = false, other = false } = {}) {
  const calls = { push: 0, pop: 0, exit: 0 };
  const Module = {
    runtimeKeepalivePush: () => void calls.push++,
    runtimeKeepalivePop: () => void calls.pop++,
    maybeExit: () => void calls.exit++,
    // The glue's safeSetTimeout: push the keepalive, then setTimeout (which workerd refuses outside a request).
    safeSetTimeout: (/** @type {Function} */ func, /** @type {number} */ ms) => {
      calls.push++;
      if (refuse) throw new Error("Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, ...");
      if (other) throw new TypeError("unrelated");
      return setTimeout(() => {
        calls.pop++;
        func();
      }, ms);
    },
  };
  return { Module, calls };
}

beforeEach(() => {
  scheduler.monoEntries.clear();
  originalClearCalls = [];
  // The spy stands in for the platform's clearTimeout that installSchedulerHook wraps.
  globalThis.clearTimeout = /** @type {any} */ ((h) => {
    originalClearCalls.push(h);
    return realClear(h);
  });
});
afterEach(() => {
  for (const h of scheduler.monoEntries.keys()) if (typeof h !== "string") realClear(/** @type {any} */ (h));
  scheduler.monoEntries.clear();
  globalThis.clearTimeout = realClear;
});

describe("clearTimeout in the fallback", () => {
  test("a real handle is cleared through the original and forgotten", () => {
    const { Module } = fakeModule();
    scheduler.installSchedulerHook(Module);
    let fired = false;
    const handle = Module.safeSetTimeout(() => (fired = true), 30);
    assert.equal(scheduler.monoEntries.size, 1);
    assert.equal(scheduler.monoEntries.get(handle)?.fake, false);
    globalThis.clearTimeout(handle);
    assert.deepEqual(originalClearCalls, [handle]);
    assert.equal(scheduler.monoEntries.size, 0);
    return new Promise((resolve) => setTimeout(() => (assert.equal(fired, false), resolve(undefined)), 60));
  });

  test("a fake handle (the platform refused the timer) is never passed to the original clearTimeout", () => {
    const { Module } = fakeModule({ refuse: true });
    scheduler.installSchedulerHook(Module);
    const handle = Module.safeSetTimeout(() => {}, 5);
    assert.match(String(handle), /^cfwfake\d+$/);
    assert.equal(scheduler.monoEntries.get(handle)?.fake, true);
    globalThis.clearTimeout(handle);
    assert.deepEqual(originalClearCalls, [], "the fake handle must not reach the platform");
    assert.equal(scheduler.monoEntries.size, 0);
  });

  test("a handle the hook does not know goes to the original", () => {
    const { Module } = fakeModule();
    scheduler.installSchedulerHook(Module);
    const t = setTimeout(() => {}, 1000);
    globalThis.clearTimeout(t);
    assert.deepEqual(originalClearCalls, [t]);
  });
});

describe("refusal, rescue and linger", () => {
  test("only the global-scope refusal is swallowed; any other error is rethrown after releasing the keepalive", () => {
    const refused = fakeModule({ refuse: true });
    scheduler.installSchedulerHook(refused.Module);
    refused.Module.safeSetTimeout(() => {}, 0);
    assert.equal(refused.calls.pop, 0, "the +1 of a refused (fake) entry stays until it fires");
    const other = fakeModule({ other: true });
    scheduler.installSchedulerHook(other.Module);
    assert.throws(() => other.Module.safeSetTimeout(() => {}, 0), /unrelated/);
    assert.equal(other.calls.push, other.calls.pop, "the push is balanced by a pop");
  });

  test("a due fake entry is fired once by rescueOverdue, balanced, followed by maybeExit; it is then gone", () => {
    const { Module, calls } = fakeModule({ refuse: true });
    scheduler.installSchedulerHook(Module);
    let fired = 0;
    Module.safeSetTimeout(() => void fired++, 0);
    scheduler.rescueOverdue();
    scheduler.rescueOverdue();
    assert.equal(fired, 1);
    assert.equal(calls.push, calls.pop);
    assert.equal(calls.exit, 1);
    assert.equal(scheduler.monoEntries.size, 0);
  });

  test("a thrown ExitStatus in a fallback fire is reported and not rethrown", () => {
    const { Module } = fakeModule({ refuse: true });
    /** @type {unknown[]} */
    const seen = [];
    scheduler.installSchedulerHook(Module, { onExitStatus: (what, status) => seen.push([what, status]) });
    Module.safeSetTimeout(() => {
      throw Object.assign(new Error("Program terminated with exit(1)"), { name: "ExitStatus", status: 1 });
    }, 0);
    scheduler.rescueOverdue();
    assert.deepEqual(seen, [["fake-fire", 1]]);
  });

  test("an entry that has not reached its due time is left alone", () => {
    const { Module } = fakeModule({ refuse: true });
    scheduler.installSchedulerHook(Module);
    Module.safeSetTimeout(() => assert.fail("fired early"), 60000);
    scheduler.rescueOverdue();
    assert.equal(scheduler.monoEntries.size, 1);
  });

  test("lingerUntilIdle returns at once when Mono has nothing pending, and keeps going while it has", async () => {
    await scheduler.lingerUntilIdle();
    const { Module } = fakeModule({ refuse: true });
    scheduler.installSchedulerHook(Module);
    let fired = false;
    Module.safeSetTimeout(() => (fired = true), 5);
    await scheduler.lingerUntilIdle();
    assert.equal(fired, true);
    assert.equal(scheduler.monoEntries.size, 0);
  });

  test("installation fails with a CFW2011-class error when the glue lacks a hook", () => {
    assert.throws(() => scheduler.installSchedulerHook({ safeSetTimeout() {} }), /CFW2011-class failure/);
    assert.throws(() => scheduler.installSchedulerHook({}), /safeSetTimeout missing/);
  });
});
