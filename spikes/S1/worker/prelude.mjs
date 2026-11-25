// Evaluated BEFORE the .NET loader modules (index.mjs imports it first). Provides:
//  * the global-scope audit shim (variant.audit): wraps and counts the APIs that workerd restricts in global
//    scope, tagging every call with the phase it happened in ("module" = synchronous module evaluation,
//    "idle" = after module evaluation but outside any request, "init" / "request" = inside a request);
//  * the `process` mask (variant.mask): hides `process` from the loader while the runtime loads/initialises
//    (DEC-46 fallback for Node compat on).
// With neither flag set this module only exports no-op helpers, so the default Worker pays nothing.
import variant from "./variant.generated.mjs";

const realPerfNow = performance.now.bind(performance);
const realDateNow = Date.now.bind(Date);

export const audit = {
  phase: "module",
  calls: [], // first 400 calls in order: {seq, fn, phase, t, error?}
  counts: {}, // "fn@phase" -> n
  errors: {}, // fn -> first error message
  moduleScope: { dateNow: realDateNow(), perfNow: realPerfNow(), at: "prelude" },
};

export function setPhase(p) {
  audit.phase = p;
}

function record(fn) {
  const key = `${fn}@${audit.phase}`;
  audit.counts[key] = (audit.counts[key] ?? 0) + 1;
  const entry = { seq: audit.calls.length, fn, phase: audit.phase, t: Number(realPerfNow().toFixed(3)) };
  if (audit.calls.length < 400) audit.calls.push(entry);
  return entry;
}

function wrapMethod(target, key, label, thisArg = target) {
  const orig = target[key];
  if (typeof orig !== "function") return;
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value: function (...args) {
      const entry = record(label);
      try {
        return orig.apply(thisArg === undefined ? this : thisArg, args);
      } catch (e) {
        entry.error = String(e?.message ?? e).slice(0, 240);
        audit.errors[label] ??= entry.error;
        throw e;
      }
    },
  });
}

if (variant.audit) {
  wrapMethod(globalThis.crypto, "getRandomValues", "crypto.getRandomValues");
  wrapMethod(globalThis.crypto, "randomUUID", "crypto.randomUUID");
  for (const k of ["setInterval", "clearTimeout", "clearInterval", "queueMicrotask", "fetch"]) {
    wrapMethod(globalThis, k, k, globalThis);
  }
  // setTimeout also records the delay and whether/when its callback fired (used to diagnose cross-request timers).
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  globalThis.setTimeout = function (fn, ms, ...rest) {
    const entry = record("setTimeout");
    entry.ms = ms ?? 0;
    entry.stack = (new Error().stack ?? "").split("\n").slice(2, 5).map((l) => l.trim().replace(/file:.*\//, "")).join(" < ");
    try {
      return realSetTimeout(
        typeof fn === "function"
          ? (...a) => {
              entry.fired = `${audit.phase}@${Number(realPerfNow().toFixed(3))}`;
              return fn(...a);
            }
          : fn,
        ms,
        ...rest,
      );
    } catch (e) {
      entry.error = String(e?.message ?? e).slice(0, 240);
      audit.errors.setTimeout ??= entry.error;
      throw e;
    }
  };
  wrapMethod(globalThis.performance, "now", "performance.now");

  const RealDate = globalThis.Date;
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      if (args.length === 0) record("new Date()");
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      record("Date()");
      return Reflect.apply(target, thisArg, args);
    },
    get(target, prop, receiver) {
      if (prop === "now") return () => (record("Date.now"), target.now());
      return Reflect.get(target, prop, receiver);
    },
  });

  // Dynamic import(): the stager rewrites non-literal import() in the loader/runtime to this (--audit).
  globalThis.__cfwImport = (spec) => {
    const entry = record("import()");
    entry.spec = String(spec).slice(0, 80);
    return import(/* @vite-ignore */ spec);
  };
}

// ---- process mask ----
let masked = false;
let savedDescriptor;
let hadOwnProcess = false;
if (variant.mask) {
  savedDescriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
  hadOwnProcess = Boolean(savedDescriptor);
  Object.defineProperty(globalThis, "process", { configurable: true, writable: true, value: undefined });
  masked = true;
}

/** Restores `process` once the runtime is initialised (no-op unless masked). */
export function unmask() {
  if (!masked) return;
  if (hadOwnProcess) Object.defineProperty(globalThis, "process", savedDescriptor);
  else delete globalThis.process;
  masked = false;
}

/** What environment checks would see right now (loader/Emscripten flags come from the stage-time diagnostic patches P7/P8). */
export function snapshotEnv(label) {
  const p = globalThis.process;
  return {
    at: label,
    variant: variant.variant,
    processType: typeof p,
    processVersionsNode: typeof p === "object" && p !== null ? (p.versions?.node ?? null) : null,
    windowType: typeof window,
    importScriptsType: typeof importScripts,
    loader: globalThis.__cfwEnv?.() ?? null, // {node, web, shell} as computed inside dotnet.js
    emscripten: globalThis.__cfwEmEnv ?? null, // {web, worker, node, shell} as computed inside dotnet.native.js
    masked,
  };
}
