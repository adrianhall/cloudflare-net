// Version-tolerant variants of the S1 patches that did not survive a runtime change (.NET 10.0.x vs 11.0.0), found by S11.
// Same ids and replacements' intent as spikes/S1/scripts/patches.mjs; differences are limited to what the break needed:
//   P1  count 0 or 1  (the byte-compiled feature probe only exists in 11; the post-condition "no `new WebAssembly.Module(`
//                      left in dotnet.js" is what matters)
//   P2  identifiers captured from the match instead of hard-coded (`o`): the original still MATCHED 10.x but its replacement
//                      calls `.arrayBuffer()` on the wrong variable (silent break, see results)
//   P3  the minified argument name is captured
//   P5  also `import("module")`; count is a range because 10 imports process x2 + module, 11 imports process, fs, url
//   P6  `import("module")` as well as `import("node:module")`
//   P7  insert after the end of whatever statement declares the flag, not after a `Ue="/"` that 10 no longer has
// Used by spikes/S1 `stage.mjs --patches ../S11/scripts/adapted.mjs` for the functional check, and by run.mjs.
import { FILE_PATCHES as BASE } from "../../S1/scripts/patches.mjs";

const override = {
  "P1-probe-validate": { expected: [0, 1] },
  "P2-native-wasm-is-module": {
    pattern: /let (\w+);if\("function"==typeof WebAssembly\.compileStreaming&&"application\/wasm"===\w+\)\1=await WebAssembly\.compileStreaming\((\w+)\);else\{.*?WebAssembly\.compile\(\w+\)\}/s,
    replacement: `let $1;{const cfwBuf=await $2.arrayBuffer();if(!(cfwBuf instanceof WebAssembly.Module))throw new Error("cfw: dotnet.native.wasm must be supplied as a precompiled WebAssembly.Module");$1=cfwBuf}`,
  },
  "P3-runtime-new-Function": { pattern: /new Function\("proxy",(\w+)\)/, replacement: 'cfwNoCompile("proxy",$1)' },
  "P5-loader-node-imports": { pattern: /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/, expected: [1, 10] },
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
    id: "P5b-runtime-node-imports", file: "dotnet.runtime.js", kind: "required", expected: [0, 10],
    pattern: /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/,
    replacement: `(()=>{throw new Error("cfw: Node module '$1' is not available on Workers (runtime took a Node path)")})()`,
    when: (o) => !o.keepNodeImports,
    adapted: true,
  },
];

export const FILE_PATCHES = [...BASE.map((p) => ({ ...p, ...(override[p.id] ?? {}), adapted: Boolean(override[p.id]) })), ...added];

/** Post-conditions: forbidden constructs that must be gone after the patches, per file (version-independent). */
export const POSTCONDITIONS = [
  { id: "no byte-compile in loader", file: "dotnet.js", forbidden: /new WebAssembly\.Module\(|WebAssembly\.compile\(|compileStreaming/ },
  { id: "no literal Node import() in loader", file: "dotnet.js", forbidden: /import\(\/\*! webpackIgnore: true \*\/"[^"]+"\)/ },
  { id: "no new Function in runtime", file: "dotnet.runtime.js", forbidden: /new Function\(/ },
  { id: "no literal Node import() in runtime", file: "dotnet.runtime.js", forbidden: /import\(\/\*! webpackIgnore: true \*\/"[^"]+"\)/ },
  { id: "no new WebAssembly.Module in runtime", file: "dotnet.runtime.js", forbidden: /new WebAssembly\.Module\(/ },
  { id: "no Node import() in glue", file: "dotnet.native.js", forbidden: /import\(['"](node:)?module['"]\)/ },
];
