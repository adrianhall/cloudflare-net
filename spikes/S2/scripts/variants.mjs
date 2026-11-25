// S2 build variants = S1's variants (release, icu, hybrid, ...) plus the chunk B ones. Shape as in S1's variants.mjs.
//   orders: adds Orders.cs (STJ source-gen + workflow step bodies)   aot: RunAOTCompilation=true (needs wasm-tools)
//   phases: local-only instrumentation of WebAssembly.instantiate (worker/phases.mjs)
import { VARIANTS as S1 } from "../../S1/scripts/variants.mjs";

const base = S1.release;
export const VARIANTS = {
  ...S1,
  orders: { ...base, msbuild: ["-p:S2Orders=true"] },
  aot: { ...base, msbuild: ["-p:S2Aot=true"] },
  "orders-aot": { ...base, msbuild: ["-p:S2Orders=true", "-p:S2Aot=true"] },
  "orders-icu": { ...S1.icu, msbuild: [...S1.icu.msbuild, "-p:S2Orders=true"] },
  phases: { ...base, phases: true },
};
