// Minimal host for S5 (derived from the S1 host; no audit/prelude). Lazy init, promise memoised per isolate.
// The assemblies are `.bin` Data imports, the native runtime a `.wasm` CompiledWasm import (DEC-29): neither
// needs a module rule.
import { dotnet } from "./dotnet/dotnet.js";
import bootConfig from "./dotnet/boot.generated.mjs";
import nativeModule from "./dotnet/dotnet.native.wasm"; // referenced so the module is bundled; the loader finds it via bootConfig
import extras from "./extras.generated.mjs";

void nativeModule;

/** Identifies the isolate and counts invocations per entry kind (evidence for "N sequential invocations on one isolate"). */
export const isolate = {
  id: Math.random().toString(16).slice(2, 10),
  startedAt: Date.now(),
  invocations: {},
  last: {},
  extraModules: extras.length,
  extraBytes: extras.reduce((n, b) => n + b.byteLength, 0),
};

export function nextSeq(kind) {
  return (isolate.invocations[kind] = (isolate.invocations[kind] ?? 0) + 1);
}

const hostImports = {
  hostUpper: (s) => s.toUpperCase(),
  hostDelay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  hostDelayValue: (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms)),
};

let runtimePromise;

/** Returns the memoised .NET runtime API and the exports of the app assembly. */
export function ensureRuntime() {
  return (runtimePromise ??= start().catch((err) => {
    runtimePromise = undefined;
    throw err;
  }));
}

async function start() {
  const api = await dotnet.withConfig(bootConfig).withDiagnosticTracing(false).create();
  api.setModuleImports("cfw", hostImports);
  const exports = await api.getAssemblyExports(bootConfig.mainAssemblyName);
  return { api, exports };
}

/**
 * DEC-65 timer pump. Mono schedules zero-delay timeouts that workerd cancels when the invocation ends; keeping
 * the context alive for one macrotask lets them fire. `pumpEnabled` is read from the PUMP text binding so the
 * with/without comparison is a deploy-level (or `cf dev`) switch.
 */
export function pump(ctx, env) {
  if (env.PUMP === "off" || env.PUMP === "strict") return false;
  ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, 0)));
  return true;
}
