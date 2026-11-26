// The DEC-64 loader patch set (spec §6.1 rule 2): the single definition of patches P1-P6 and P5b, the scheduler-hook assertions
// A1-A9, the post-conditions and the capture lint. Ported from spikes/S1/scripts/patches.mjs with the S11 adapted patterns
// (identifiers captured, never hard-coded; P5/P6 also accept "module"; P5b new in .NET 10).
//
// Counts are exact per tested runtime version (data/tested-runtimes.json); a mismatch is CFW2011.

const NO_NODE = `function cfwNoNode(m){throw new Error("cfw: Node module '"+m+"' is not available on Workers (loader took a Node path)")}\n`;
const NO_COMPILE = `function cfwNoCompile(){throw new Error("cfw: runtime code generation is not available on Workers")}\n`;

/** Text prepended to each patched file (helpers the replacements call). */
export const PRELUDES = { "dotnet.js": NO_NODE, "dotnet.runtime.js": NO_COMPILE, "dotnet.native.js": NO_NODE };

/** Files the patch set touches. `dotnet.js` comes from the publish root (loader template), the others from `_framework`. */
export const PATCHED_FILES = ["dotnet.js", "dotnet.runtime.js", "dotnet.native.js"];

/**
 * @typedef {{ id: string, name: string, file: string, pattern: string | RegExp, replacement: string }} Patch
 */

/** @type {Patch[]} patch order within a file is the array order */
export const PATCHES = [
  {
    id: "P1", name: "probe-validate", file: "dotnet.js",
    // The exception-handling feature probe compiled a tiny module from bytes; validate() needs no compile.
    pattern: /new WebAssembly\.Module\((Uint8Array\.from\(atob\("[^"]+"\),e=>e\.codePointAt\(0\)\))\),!0/,
    replacement: "WebAssembly.validate($1)",
  },
  {
    id: "P2", name: "native-wasm-is-module", file: "dotnet.js",
    // dotnet.native.wasm is never compiled from bytes or streaming: the asset must already be a WebAssembly.Module. All three
    // identifiers (result variable, response variable) are captured from the match.
    pattern: /let (\w+);if\("function"==typeof WebAssembly\.compileStreaming&&"application\/wasm"===\w+\)\1=await WebAssembly\.compileStreaming\((\w+)\);else\{.*?WebAssembly\.compile\(\w+\)\}/s,
    replacement: `let $1;{const cfwBuf=await $2.arrayBuffer();if(!(cfwBuf instanceof WebAssembly.Module))throw new Error("cfw: dotnet.native.wasm must be supplied as a precompiled WebAssembly.Module");$1=cfwBuf}`,
  },
  {
    id: "P5", name: "loader-node-imports", file: "dotnet.js",
    // Wrangler's bundler resolves literal import("process"/"fs"/"url"/"module"); those are Node-only branches (ENVIRONMENT_IS_NODE)
    // that never run with Node compat off (DEC-46).
    pattern: /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/,
    replacement: 'cfwNoNode("$1")',
  },
  {
    id: "P3", name: "runtime-new-Function", file: "dotnet.runtime.js",
    pattern: /new Function\("proxy",(\w+)\)/, replacement: 'cfwNoCompile("proxy",$1)',
  },
  {
    id: "P4", name: "jiterpreter-new-Module", file: "dotnet.runtime.js",
    pattern: "new WebAssembly.Module(", replacement: "cfwNoCompile(",
  },
  {
    id: "P5b", name: "runtime-node-imports", file: "dotnet.runtime.js",
    // The runtime file has no cfwNoNode helper, so the replacement is self-contained.
    pattern: /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/,
    replacement: `(()=>{throw new Error("cfw: Node module '$1' is not available on Workers (runtime took a Node path)")})()`,
  },
  {
    id: "P6", name: "native-node-module", file: "dotnet.native.js",
    pattern: /await import\(['"](?:node:)?module['"]\)/, replacement: "cfwNoNode('node:module')",
  },
];

/**
 * Scheduler-hook assertions (S10 `assert-runtime.mjs`); assertion only, nothing is rewritten. A5-A9 are shape-tolerant (the relinked
 * glue is minified with double quotes, the prebuilt glue is pretty-printed with single quotes).
 * @type {{ id: string, name: string, file: string, pattern: string }[]}
 */
export const ASSERTIONS = [
  { id: "A1", name: "timer-tick-function", file: "dotnet.runtime.js", pattern: "function mono_wasm_schedule_timer_tick\\(\\)\\{" },
  { id: "A2", name: "timer-slot", file: "dotnet.runtime.js", pattern: "\\w+=\\w+\\.safeSetTimeout\\(mono_wasm_schedule_timer_tick,\\w+\\)" },
  { id: "A3", name: "background-flag", file: "dotnet.runtime.js", pattern: "\\w+\\|\\|\\(\\w+=\\w+\\.safeSetTimeout\\(\\w+,0\\)\\)" },
  { id: "A4", name: "safeSetTimeout-sites", file: "dotnet.runtime.js", pattern: "\\.safeSetTimeout\\(" },
  { id: "A5", name: "module-export", file: "dotnet.native.js", pattern: "Module\\[['\"]safeSetTimeout['\"]\\]\\s*=\\s*safeSetTimeout;" },
  { id: "A6", name: "safeSetTimeout-body", file: "dotnet.native.js", pattern: "var safeSetTimeout\\s*=\\s*\\(func,\\s*timeout\\)\\s*=>\\s*\\{\\s*runtimeKeepalivePush\\(\\);\\s*return setTimeout\\(\\(\\)\\s*=>\\s*\\{\\s*runtimeKeepalivePop\\(\\);\\s*callUserCallback\\(func\\);" },
  { id: "A7", name: "keepalive-push-export", file: "dotnet.native.js", pattern: "Module\\[['\"]runtimeKeepalivePush['\"]\\]\\s*=\\s*runtimeKeepalivePush;" },
  { id: "A8", name: "keepalive-pop-export", file: "dotnet.native.js", pattern: "Module\\[['\"]runtimeKeepalivePop['\"]\\]\\s*=\\s*runtimeKeepalivePop;" },
  { id: "A9", name: "maybeExit-export", file: "dotnet.native.js", pattern: "Module\\[['\"]maybeExit['\"]\\]\\s*=\\s*maybeExit;" },
];

/** Post-conditions: forbidden constructs that must be gone after the patches (version-independent). */
export const POSTCONDITIONS = [
  { id: "no byte-compile in loader", file: "dotnet.js", forbidden: /new WebAssembly\.Module\(|WebAssembly\.compile\(|compileStreaming/ },
  { id: "no literal Node import() in loader", file: "dotnet.js", forbidden: /import\(\/\*! webpackIgnore: true \*\/"[^"]+"\)/ },
  { id: "no new Function in runtime", file: "dotnet.runtime.js", forbidden: /new Function\(/ },
  { id: "no literal Node import() in runtime", file: "dotnet.runtime.js", forbidden: /import\(\/\*! webpackIgnore: true \*\/"[^"]+"\)/ },
  { id: "no new WebAssembly.Module in runtime", file: "dotnet.runtime.js", forbidden: /new WebAssembly\.Module\(/ },
  { id: "no Node import() in glue", file: "dotnet.native.js", forbidden: /import\(['"](node:)?module['"]\)/ },
];

/** Number of matches of a string or RegExp pattern in `text`. */
export function countMatches(text, pattern) {
  if (pattern instanceof RegExp) {
    const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
    return [...text.matchAll(re)].length;
  }
  return text.split(pattern).length - 1;
}

/**
 * Replaces all matches of `patch.pattern`. When `expected` is a number the match count must equal it (the caller reports CFW2011);
 * `null` skips the count check (CloudflareAllowUntestedRuntime).
 * @param {string} text
 * @param {Patch} patch
 * @param {number | null} expected
 * @returns {{ text: string, count: number, ok: boolean }}
 */
export function applyPatch(text, patch, expected) {
  const count = countMatches(text, patch.pattern);
  if (expected !== null && count !== expected) return { text, count, ok: false };
  if (patch.pattern instanceof RegExp) {
    const re = new RegExp(patch.pattern.source, patch.pattern.flags.includes("g") ? patch.pattern.flags : patch.pattern.flags + "g");
    return { text: text.replace(re, patch.replacement), count, ok: true };
  }
  return { text: text.split(patch.pattern).join(patch.replacement), count, ok: true };
}

/**
 * Classifies a runtime-pack version against the tested list (S11 §10).
 *  - tested: the exact version has its own row.
 *  - untested-servicing: same major.minor as a tested version; the newest tested row of that major.minor is the baseline.
 *  - untested-major-minor: no tested version with this major.minor; no count row exists.
 * @param {string} version
 * @param {string[]} tested
 */
export function classifyRuntime(version, tested) {
  if (tested.includes(version)) return { status: "tested", baseline: version };
  const majorMinor = (/** @type {string} */ v) => v.split(".").slice(0, 2).join(".");
  const sameLine = tested.filter((t) => majorMinor(t) === majorMinor(version));
  if (sameLine.length) {
    const patch = (/** @type {string} */ v) => Number(v.split(".")[2]);
    return { status: "untested-servicing", baseline: sameLine.sort((a, b) => patch(a) - patch(b)).at(-1) ?? null };
  }
  return { status: "untested-major-minor", baseline: null };
}

// ---- capture lint (DEC-64 (c)) ----
const SHORT_OK = new Set(["if", "in", "of", "do"]); // 2-letter JS keywords

/**
 * Hard-coded 1-2 character identifiers in a replacement string. String literals and `$n` capture references are ignored. Limits (spec):
 * a legitimate short local is a false positive; minified names of 3 or more characters are missed.
 * @param {string} replacement
 */
export function hardCodedShortIdentifiers(replacement) {
  const text = replacement
    .replace(/\$(\d+|&|`|')/g, " ")
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
  const ids = [...text.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)].map((m) => m[0]);
  return [...new Set(ids.filter((n) => n.length <= 2 && !SHORT_OK.has(n)))];
}

/**
 * @param {Patch[]} patches
 * @returns {{ id: string, file: string, status: "pass" | "FAIL", hardCoded: string[] }[]}
 */
export function lintPatches(patches) {
  return patches.map((p) => {
    const hardCoded = hardCodedShortIdentifiers(p.replacement);
    return { id: p.id, file: p.file, status: hardCoded.length ? "FAIL" : "pass", hardCoded };
  });
}
