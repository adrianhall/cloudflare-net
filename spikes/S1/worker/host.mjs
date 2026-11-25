// Hand-written host shim for S1 (the SDK will generate this later, spec §6.1).
//
// Responsibilities:
//  * Init strategy by variant (variant.generated.mjs): "lazy" (default, DEC-15: first request starts the runtime,
//    promise memoised in module scope), "eager" (start at module scope) or "partial" (create a WebAssembly.Instance
//    of the native module at module scope), both for the global-scope audit.
//  * Never compile WebAssembly from bytes (DEC-03): `dotnet.native.wasm` is imported by Wrangler as a
//    precompiled `WebAssembly.Module` (CompiledWasm rule) and handed to the loader, whose compile step
//    is patched at stage time to accept a Module (scripts/stage.mjs, patch P2).
//  * Managed assemblies are `.bin` Data imports (ArrayBuffer), passed as `buffer` assets (DEC-29).
//  * JSImport surface for the interop routes (module "cfw").
import { dotnet } from "./dotnet/dotnet.js";
import bootConfig from "./dotnet/boot.generated.mjs";
import nativeModule from "./dotnet/dotnet.native.wasm";
import variant from "./variant.generated.mjs";
import { audit, setPhase, snapshotEnv, unmask } from "./prelude.mjs";

export const timing = { initMs: null, initPhaseStart: null, partialInstanceMs: null, partialError: null, eagerError: null };

// ---- JS functions imported by C# ([JSImport(..., "cfw")]) ----
const hostImports = {
  hostUpper: (s) => s.toUpperCase(),
  hostDelay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  hostDelayValue: (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms)),
  hostFetchText: async (url) => (await fetch(url)).text(),
  hostChecksum: (data) => data.reduce((a, b) => a + b, 0), // data: Uint8Array copy of the C# byte[]
  hostFill: (view, start) => {
    // view: MemoryView over the C# ArraySegment<byte> (wasm memory); only valid during this call.
    const bytes = new Uint8Array(view.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = start + i;
    view.set(bytes);
  },
};

// ---- handle-release test support (chunk C, TR-2) ----
export const leak = { created: 0, finalized: 0, callbacksInvoked: 0, isolateId: Math.random().toString(16).slice(2, 10), requests: 0 };
const registry = new FinalizationRegistry(() => {
  leak.finalized++;
});
const liveCallbacks = new Map();

Object.assign(hostImports, {
  // [JSImport] returning a JS object: C# receives a JSObject proxy. The host also watches it with its own
  // FinalizationRegistry so the test can see whether workerd runs finalizers for dropped objects.
  makeObj: (i) => {
    const o = { v: i, payload: new Array(64).fill(i) };
    registry.register(o, 0);
    leak.created++;
    return o;
  },
  // C# passes a managed callback (JS function proxy holding a GC handle); JS calls it once and drops it.
  takeCallback: (cb, i) => {
    liveCallbacks.set(i, cb);
    cb(i);
    leak.callbacksInvoked++;
    liveCallbacks.delete(i);
  },
});

let runtimePromise;

/** Returns the memoised .NET runtime API + the exports of the app assembly. */
export function ensureRuntime(origin = "request") {
  return (runtimePromise ??= start(origin).catch((err) => {
    runtimePromise = undefined; // allow a retry on the next request after a failed init
    throw err;
  }));
}

async function start(origin) {
  const fromModuleScope = origin === "module";
  if (!fromModuleScope) setPhase("init");
  const t0 = performance.now();
  const api = await dotnet.withConfig(bootConfig).withDiagnosticTracing(false).create();
  api.setModuleImports("cfw", hostImports);
  const exports = await api.getAssemblyExports(bootConfig.mainAssemblyName);
  timing.initMs = Number((performance.now() - t0).toFixed(3));
  unmask();
  if (!fromModuleScope) setPhase("request");
  return { api, exports };
}

// ---- global-scope experiments (S1 audit) ----
if (variant.init === "eager") {
  // Floating promise on purpose: its failure is recorded, and the first request retries lazily (see ensureRuntime).
  ensureRuntime("module").catch((e) => {
    timing.eagerError = String(e?.stack ?? e).slice(0, 600);
  });
} else if (variant.init === "partial") {
  // Furthest step that needs no real imports: instantiate the native module with stub imports. The result is not
  // adoptable by the runtime (real imports only exist once the Emscripten glue runs inside create()), so this
  // measures whether instance creation is allowed at global scope and what it costs.
  try {
    const t0 = performance.now();
    const imports = {};
    for (const { module, name, kind } of WebAssembly.Module.imports(nativeModule)) {
      if (kind !== "function") throw new Error(`unexpected non-function import ${module}.${name} (${kind})`);
      (imports[module] ??= {})[name] = () => 0;
    }
    const instance = new WebAssembly.Instance(nativeModule, imports);
    timing.partialInstanceMs = Number((performance.now() - t0).toFixed(3));
    timing.partialExports = Object.keys(instance.exports).length;
  } catch (e) {
    timing.partialError = String(e?.stack ?? e).slice(0, 600);
  }
}

export { audit, snapshotEnv };
