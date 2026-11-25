// Hand-written host shim for S1 (the SDK will generate this later, spec §6.1).
//
// Responsibilities:
//  * Lazy init (DEC-15): the .NET runtime starts on the first request that needs it; the promise is
//    memoised in module scope for the life of the isolate.
//  * Never compile WebAssembly from bytes (DEC-03): `dotnet.native.wasm` is imported by Wrangler as a
//    precompiled `WebAssembly.Module` (CompiledWasm rule) and handed to the loader, whose compile step
//    is patched at stage time to accept a Module (scripts/stage.mjs, patch P2).
//  * Managed assemblies are `.bin` Data imports (ArrayBuffer), passed as `buffer` assets (DEC-29).
import { dotnet } from "./dotnet/dotnet.js";
import bootConfig from "./dotnet/boot.generated.mjs";

let runtimePromise;

/** Returns the memoised .NET runtime API + the exports of the app assembly. */
export function ensureRuntime() {
  return (runtimePromise ??= start().catch((err) => {
    runtimePromise = undefined; // allow a retry on the next request after a failed init
    throw err;
  }));
}

async function start() {
  const api = await dotnet
    .withConfig(bootConfig)
    .withDiagnosticTracing(false)
    .create();
  const exports = await api.getAssemblyExports(bootConfig.mainAssemblyName);
  return { api, exports };
}
