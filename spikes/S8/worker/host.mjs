// S8 host shim: lazy runtime init (DEC-15) with the MONO_GC_PARAMS value as an init-time input.
// Never compiles WebAssembly from bytes (DEC-03): see S1's stage patches. Timer pump (DEC-65) lives in index.mjs.
import { dotnet } from "./dotnet/dotnet.js";
import bootConfig from "./dotnet/boot.generated.mjs";
import variant from "./variant.generated.mjs";

export const isolateId = Math.random().toString(16).slice(2, 10);
export const counters = { requests: 0, startedAt: Date.now() };
export const init = { gcRequested: null, gcApplied: null, initCount: 0 };

// The runtime writes Mono/Emscripten messages (GC option warnings, fatal "out of memory" text) with console.log/error.
// Keep the last lines so /hostlog can show them even when the runtime is dead (the platform log may not).
export const consoleTail = [];
export const consoleHead = []; // the first lines, which survive a flood of repeated messages after a fatal error
for (const level of ["log", "error", "warn"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    const line = `${level}: ${args.map(String).join(" ")}`.slice(0, 600);
    if (consoleHead.length < 12) consoleHead.push(line);
    consoleTail.push(line);
    if (consoleTail.length > 80) consoleTail.shift();
    original(...args);
  };
}

let runtimePromise;

/**
 * Memoised .NET runtime: {api, exports}. `gcOverride` (a MONO_GC_PARAMS string) only counts for the call that
 * actually initialises the runtime; without it the build's default (`variant.gc`, possibly empty) is used.
 */
export function ensureRuntime(gcOverride) {
  return (runtimePromise ??= start(gcOverride).catch((err) => {
    runtimePromise = undefined;
    throw err;
  }));
}

async function start(gcOverride) {
  const gc = gcOverride ?? variant.gc ?? "";
  init.gcRequested = gc;
  init.initCount++;
  let builder = dotnet.withConfig(bootConfig).withDiagnosticTracing(false);
  if (gc) builder = builder.withEnvironmentVariable("MONO_GC_PARAMS", gc);
  const api = await builder.create();
  init.gcApplied = gc;
  const exports = await api.getAssemblyExports(bootConfig.mainAssemblyName);
  return { api, exports };
}

/** Forgets the runtime so the next ensureRuntime() starts a new one (recovery experiment after a fatal runtime exit). */
export function resetRuntime() {
  runtimePromise = undefined;
}

export function linearMemoryBytes(api) {
  return api.Module.HEAPU8.byteLength;
}

export { variant };
