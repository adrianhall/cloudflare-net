// Version-tolerant variants of the S1 patches that did not survive a runtime change (.NET 10.0.x vs 11.0.0), found by S11.
// Same ids and replacements' intent as spikes/S1/scripts/patches.mjs; differences are limited to what the break needed:
//   P1  exact count 0 on 10.x (the byte-compiled feature probe only exists in 11; the post-condition "no `new WebAssembly.Module(`
//                      left in dotnet.js" carries the guarantee)
//   P2  identifiers captured from the match instead of hard-coded (`o`): the original still MATCHED 10.x but its replacement
//                      calls `.arrayBuffer()` on the wrong variable (silent break, see results)
//   P3  the minified argument name is captured
//   P5  also `import("module")`; the exact count differs per version (10: process x2 + module = 3; 11: process, fs, url = 4)
//   P6  `import("module")` as well as `import("node:module")`
//   P7  insert after the end of whatever statement declares the flag, not after a `Ue="/"` that 10 no longer has
// Used by spikes/S1 `stage.mjs --patches ../S11/scripts/adapted.mjs` for the functional check, and by run.mjs.
import { FILE_PATCHES as BASE } from "../../S1/scripts/patches.mjs";

/** Runtime-pack versions this patch set has been validated on (patches, post-conditions, A1-A6 and a functional check). */
export const TESTED = ["10.0.9", "10.0.14", "11.0.0"];

/**
 * EXACT expected match count per patch, per tested runtime version (the DEC-64 rule: exact counts, never ranges).
 * A 0 means "this construct does not exist in that version" and still fails if it appears. Values were taken from the dry run
 * (results/targets.json) and checked against the patched files by the post-conditions and the functional check.
 */
export const EXPECTED = {
  "11.0.0": { "P1-probe-validate": 1, "P2-native-wasm-is-module": 1, "P3-runtime-new-Function": 1, "P4-jiterpreter-new-Module": 3, "P5-loader-node-imports": 4, "P5b-runtime-node-imports": 0, "P6-native-node-module": 1, "P7-diag-loader-env": 1, "P8-diag-emscripten-env": 1, "P9-audit-import": 4, "P9-audit-import-runtime": 1 },
  "10.0.9": { "P1-probe-validate": 0, "P2-native-wasm-is-module": 1, "P3-runtime-new-Function": 1, "P4-jiterpreter-new-Module": 3, "P5-loader-node-imports": 3, "P5b-runtime-node-imports": 2, "P6-native-node-module": 1, "P7-diag-loader-env": 1, "P8-diag-emscripten-env": 1, "P9-audit-import": 4, "P9-audit-import-runtime": 1 },
};
EXPECTED["10.0.14"] = EXPECTED["10.0.9"]; // identical JS apart from the git hash / version string (diff-metrics.json)

/**
 * Exact count per tested version for S10's scheduler assertions A1-A9 (S10 itself asserts 1, A4: 3). Kept as a table so a changed
 * expectation in S10 is noticed, and so each version asserts its own number as DEC-64 requires.
 */
const A_ROW = { A1: 1, A2: 1, A3: 1, A4: 3, A5: 1, A6: 1, A7: 1, A8: 1, A9: 1 };
export const ASSERTION_EXPECTED = { "10.0.9": A_ROW, "10.0.14": A_ROW, "11.0.0": A_ROW };

/**
 * Classifies a runtime-pack version against the tested list:
 *  - "tested": exact version in TESTED; its own row applies.
 *  - "untested-servicing": same major.minor as a tested version; the newest tested servicing row of that major.minor is the baseline.
 *  - "untested-major-minor": no tested version with this major.minor; no count row exists.
 */
export function classifyRuntime(version, tested = TESTED) {
  if (tested.includes(version)) return { status: "tested", baseline: version };
  const mm = (v) => v.split(".").slice(0, 2).join(".");
  const sameLine = tested.filter((t) => mm(t) === mm(version));
  if (sameLine.length) {
    const num = (v) => Number(v.split(".")[2]);
    return { status: "untested-servicing", baseline: sameLine.sort((a, b) => num(a) - num(b)).at(-1) };
  }
  return { status: "untested-major-minor", baseline: null };
}

/** The adapted patch list with exact counts for `version` (null expected = no count row; only possible for an untested major.minor). */
export function patchesForVersion(version, tested = TESTED) {
  const { baseline } = classifyRuntime(version, tested);
  const row = baseline ? EXPECTED[baseline] : null;
  return FILE_PATCHES_ALL.map((p) => ({ ...p, expected: row ? row[p.id] : null }));
}

/**
 * The untested-version policy (S11 §10; extends CFW2008, failures stay CFW2011):
 *  - structural failures (capture lint, post-conditions) always fail with CFW2011;
 *  - tested: every count equals the version's row, else CFW2011;
 *  - untested servicing release of a tested major.minor: counts must equal the baseline row (else CFW2011), then proceed with a CFW2008 *warning*;
 *  - untested major.minor: CFW2008 *error* unless `allowUntested` (then counts are not asserted, post-conditions still are, CFW2008 warning).
 * @param {{version: string, counts: Record<string, number>, postConditionFailures: string[], lintFailures: string[], allowUntested?: boolean, tested?: string[]}} input
 */
export function decide({ version, counts, postConditionFailures, lintFailures, allowUntested = false, tested = TESTED }) {
  const cls = classifyRuntime(version, tested);
  const reasons = [];
  if (lintFailures.length) reasons.push(`capture lint: ${lintFailures.join(", ")}`);
  if (postConditionFailures.length) reasons.push(`post-condition: ${postConditionFailures.join(", ")}`);
  if (cls.status === "untested-major-minor") {
    if (!allowUntested) return { ...cls, action: "fail", diagnostic: "CFW2008 (error)", reasons: ["runtime pack major.minor is not in the tested list", ...reasons] };
    return { ...cls, action: reasons.length ? "fail" : "proceed-with-warning", diagnostic: reasons.length ? "CFW2011" : "CFW2008 (warning)", reasons: reasons.length ? reasons : ["untested major.minor accepted by CloudflareAllowUntestedRuntime; counts not asserted"] };
  }
  const row = EXPECTED[cls.baseline];
  const mismatches = Object.entries(row).filter(([id, n]) => counts[id] !== n).map(([id, n]) => `${id} expected ${n}, found ${counts[id]}`);
  if (mismatches.length) reasons.push(`count: ${mismatches.join("; ")}`);
  if (reasons.length) return { ...cls, action: "fail", diagnostic: "CFW2011", reasons };
  return { ...cls, action: cls.status === "tested" ? "proceed" : "proceed-with-warning", diagnostic: cls.status === "tested" ? null : "CFW2008 (warning)", reasons: cls.status === "tested" ? [] : [`untested servicing release; counts equal the ${cls.baseline} baseline`] };
}

const override = {
  "P2-native-wasm-is-module": {
    pattern: /let (\w+);if\("function"==typeof WebAssembly\.compileStreaming&&"application\/wasm"===\w+\)\1=await WebAssembly\.compileStreaming\((\w+)\);else\{.*?WebAssembly\.compile\(\w+\)\}/s,
    replacement: `let $1;{const cfwBuf=await $2.arrayBuffer();if(!(cfwBuf instanceof WebAssembly.Module))throw new Error("cfw: dotnet.native.wasm must be supplied as a precompiled WebAssembly.Module");$1=cfwBuf}`,
  },
  "P3-runtime-new-Function": { pattern: /new Function\("proxy",(\w+)\)/, replacement: 'cfwNoCompile("proxy",$1)' },
  "P5-loader-node-imports": { pattern: /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/ },
  "P6-native-node-module": { pattern: /await import\(['"](?:node:)?module['"]\)/ },
  "P7-diag-loader-env": {
    pattern: /(\w+)=!(\w+)&&!(\w+)((?:,[^;]*?)?;)/,
    replacement: "$1=!$2&&!$3$4globalThis.__cfwEnv=()=>({node:!!$3,web:!!$2,shell:!!$1});",
  },
};

// New in the .NET 10 runtime JS: `dotnet.runtime.js` itself has literal Node-only `import("process")` calls (two sites; 11.0.0 has none).
// Wrangler's bundler cannot resolve them with Node compat off ("Could not resolve process"), and no S1 patch or count covers them: the
// original set passes its counts and still fails at bundle time. The replacement is self-contained because the runtime file has no cfwNoNode helper.
const added = [
  {
    id: "P5b-runtime-node-imports", file: "dotnet.runtime.js", kind: "required", expected: 0,
    pattern: /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/,
    replacement: `(()=>{throw new Error("cfw: Node module '$1' is not available on Workers (runtime took a Node path)")})()`,
    when: (o) => !o.keepNodeImports,
    adapted: true,
  },
];

const FILE_PATCHES_ALL = [...BASE.map((p) => ({ ...p, ...(override[p.id] ?? {}), adapted: Boolean(override[p.id]) })), ...added];

/** Post-conditions: forbidden constructs that must be gone after the patches, per file (version-independent). */
export const POSTCONDITIONS = [
  { id: "no byte-compile in loader", file: "dotnet.js", forbidden: /new WebAssembly\.Module\(|WebAssembly\.compile\(|compileStreaming/ },
  { id: "no literal Node import() in loader", file: "dotnet.js", forbidden: /import\(\/\*! webpackIgnore: true \*\/"[^"]+"\)/ },
  { id: "no new Function in runtime", file: "dotnet.runtime.js", forbidden: /new Function\(/ },
  { id: "no literal Node import() in runtime", file: "dotnet.runtime.js", forbidden: /import\(\/\*! webpackIgnore: true \*\/"[^"]+"\)/ },
  { id: "no new WebAssembly.Module in runtime", file: "dotnet.runtime.js", forbidden: /new WebAssembly\.Module\(/ },
  { id: "no Node import() in glue", file: "dotnet.native.js", forbidden: /import\(['"](node:)?module['"]\)/ },
];

/** The adapted patch list as `stage.mjs --patches` consumes it: exact counts for S11_RUNTIME_VERSION (default 11.0.0). */
export const FILE_PATCHES = patchesForVersion(process.env.S11_RUNTIME_VERSION ?? "11.0.0").filter((p) => p.expected !== null);
