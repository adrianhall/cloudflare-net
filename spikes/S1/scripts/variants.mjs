// S1 build/run variants. Each variant = a dotnet configuration + stage flags + host behaviour + compat flags.
// Selected with `npm run build -- --variant <name>` (default: release). Written to worker/variant.generated.{mjs,json}
// (git-ignored), which host.mjs / prelude.mjs / cloudflare.config.ts read.
//
//   init:        "lazy" (default, DEC-15) | "eager" (init at module scope) | "partial" (WebAssembly.Instance at module scope)
//   nodeCompat:  true => compat flags dropped (nodejs_compat + v2 are on by default for compat dates >= 2026-08-04)
//   mask:        host hides `process` until runtime init completes (DEC-46 fallback)
//   audit:       install the global-scope audit shim (counts calls to forbidden-in-global-scope APIs)
export const VARIANTS = {
  release:            { config: "Release", stage: [], init: "lazy", nodeCompat: false, mask: false, audit: false },
  audit:              { config: "Release", stage: ["--audit"], init: "lazy", nodeCompat: false, mask: false, audit: true },
  // Node-compat matrix (b) and (c). (b) keeps the loader's Node import() branches so the loader runs stock.
  "nodecompat":       { config: "Release", stage: ["--keep-node-imports", "--audit"], init: "lazy", nodeCompat: true, mask: false, audit: true },
  "nodecompat-patched": { config: "Release", stage: ["--audit"], init: "lazy", nodeCompat: true, mask: false, audit: true },
  "nodecompat-masked": { config: "Release", stage: ["--keep-node-imports", "--audit"], init: "lazy", nodeCompat: true, mask: true, audit: true },
  // Debug flavour: C# Debug configuration, runtime JS left unpatched (P3/P4 skipped) to see what the scan reports.
  debug:              { config: "Debug", stage: ["--raw-runtime"], init: "lazy", nodeCompat: false, mask: false, audit: false },
  // Global-scope experiments (Release, audit on).
  // ---- chunk C size / format variants (MSBuild props published to dotnet/out/<variant>) ----
  webcil:             { config: "Release", msbuild: ["-p:S1Webcil=true"], stage: ["--webcil"], init: "lazy", nodeCompat: false, mask: false, audit: false },
  "icu":              { config: "Release", msbuild: ["-p:S1Invariant=false", "-p:WasmBuildNative=false"], stage: ["--icu-shard", "EFIGS"], init: "lazy", nodeCompat: false, mask: false, audit: false },
  "hybrid":           { config: "Release", msbuild: ["-p:S1Invariant=false", "-p:S1Hybrid=true", "-p:WasmBuildNative=false"], stage: ["--icu-shard", "EFIGS"], init: "lazy", nodeCompat: false, mask: false, audit: false },
  "icu-relink":       { config: "Release", msbuild: ["-p:S1Invariant=false"], stage: ["--icu-shard", "EFIGS"], init: "lazy", nodeCompat: false, mask: false, audit: false },
  "noconsole":        { config: "Release", msbuild: ["-p:S1NoConsole=true"], stage: [], init: "lazy", nodeCompat: false, mask: false, audit: false },
  eager:              { config: "Release", stage: ["--audit"], init: "eager", nodeCompat: false, mask: false, audit: true },
  partial:            { config: "Release", stage: ["--audit"], init: "partial", nodeCompat: false, mask: false, audit: true },
};
