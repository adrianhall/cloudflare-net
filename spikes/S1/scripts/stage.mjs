// Stages the `dotnet publish` output into worker/dotnet/ for Wrangler to bundle.
//  - copies dotnet.js (loader), dotnet.runtime.js, dotnet.native.js, dotnet.native.wasm
//  - renames managed assemblies *.dll -> managed/*.bin (DEC-17/DEC-29: Wrangler's default `Data` rule)
//  - generates boot.generated.mjs (import list + boot config; the packaging task's job per spec §6.1)
//  - applies publish-time patches to the loader/runtime (spec §6.1 rule 2). Every patch asserts the
//    exact number of matches so a runtime upgrade fails loudly instead of silently un-patching.
// Usage: node scripts/stage.mjs   (run from spikes/S1)
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const publish = "dotnet/bin/Release/net11.0/publish";
const framework = join(publish, "wwwroot/_framework");
const out = "worker/dotnet";

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "managed"), { recursive: true });

const patchLog = [];

/** Replace `pattern` in `text`, asserting exactly `expected` matches. */
function patch(file, text, id, pattern, replacement, expected = 1) {
  const re = pattern instanceof RegExp ? new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g") : null;
  const count = re ? [...text.matchAll(re)].length : text.split(pattern).length - 1;
  if (count !== expected) throw new Error(`patch ${id} on ${file}: expected ${expected} match(es), found ${count}`);
  patchLog.push(`${id} (${file}, ${count}x)`);
  return re ? text.replace(re, replacement) : text.split(pattern).join(replacement);
}

const NO_NODE = `function cfwNoNode(m){throw new Error("cfw: Node module '"+m+"' is not available on Workers (loader took a Node path)")}\n`;
const NO_COMPILE = `function cfwNoCompile(){throw new Error("cfw: runtime code generation is not available on Workers")}\n`;

// ---- dotnet.js (loader template: publish root; carries the `bundlerFriendlyImports` marker) ----
{
  const name = "dotnet.js";
  let t = readFileSync(join(publish, name), "utf8");
  // P1: the exception-handling feature probe compiled a tiny module from bytes; validate() needs no compile.
  t = patch(name, t, "P1-probe-validate",
    /new WebAssembly\.Module\((Uint8Array\.from\(atob\("[^"]+"\),e=>e\.codePointAt\(0\)\))\),!0/,
    "WebAssembly.validate($1)");
  // P2: never compile dotnet.native.wasm from bytes/streaming: the asset must already be a WebAssembly.Module.
  t = patch(name, t, "P2-native-wasm-is-module",
    /let n;if\("function"==typeof WebAssembly\.compileStreaming.*?WebAssembly\.compile\(e\)\}/s,
    `let n;{const e=await o.arrayBuffer();if(!(e instanceof WebAssembly.Module))throw new Error("cfw: dotnet.native.wasm must be supplied as a precompiled WebAssembly.Module");n=e}`);
  // P5: Wrangler's bundler resolves literal import("process"/"fs"/"url"); those are Node-only branches
  // (ENVIRONMENT_IS_NODE) that never run with Node compat off (DEC-46). Replace them with a throw.
  t = patch(name, t, "P5-loader-node-imports", /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url)"\)/, 'cfwNoNode("$1")', 4);
  writeFileSync(join(out, name), NO_NODE + t);
}

// ---- dotnet.runtime.js: dead-in-Release codegen sites (debugger proxy + jiterpreter) ----
{
  const name = "dotnet.runtime.js";
  let t = readFileSync(join(framework, name), "utf8");
  t = patch(name, t, "P3-runtime-new-Function", 'new Function("proxy",a)', 'cfwNoCompile("proxy",a)');
  t = patch(name, t, "P4-jiterpreter-new-Module", "new WebAssembly.Module(", "cfwNoCompile(", 3);
  writeFileSync(join(out, name), NO_COMPILE + t);
}

// ---- dotnet.native.js (Emscripten glue): copied verbatim unless a patch proves necessary ----
{
  const name = "dotnet.native.js";
  let t = readFileSync(join(framework, name), "utf8");
  // P6: Node-only branch (ENVIRONMENT_IS_NODE) imports node:module; unreachable with Node compat off.
  t = patch(name, t, "P6-native-node-module", "await import('node:module')", "cfwNoNode('node:module')");
  writeFileSync(join(out, name), NO_NODE + t);
}

cpSync(join(framework, "dotnet.native.wasm"), join(out, "dotnet.native.wasm"));

// ---- managed assemblies -> .bin ----
const managed = readdirSync(framework).filter((f) => f.endsWith(".dll"));
for (const f of managed) cpSync(join(framework, f), join(out, "managed", f.replace(/\.dll$/, ".bin")));

// ---- boot.generated.mjs from the SDK-generated bundler-friendly dotnet.js ----
{
  const gen = readFileSync(join(framework, "dotnet.js"), "utf8");
  const imports = [...gen.matchAll(/^import (.+?) from "(.+?)";$/gm)].map((m) => ({ clause: m[1], spec: m[2] }));
  if (imports.length < 5) throw new Error("unexpected SDK dotnet.js: could not find bundler-friendly imports");
  const start = gen.indexOf("/*json-start*/"), end = gen.indexOf("/*json-end*/");
  if (start < 0 || end < 0) throw new Error("boot config markers not found in SDK dotnet.js");
  let json = gen.slice(start + "/*json-start*/".length, end);
  const lines = imports.map(({ clause, spec }) => {
    const mapped = spec.endsWith(".dll") ? `./managed/${spec.slice(2).replace(/\.dll$/, ".bin")}` : spec;
    return `import ${clause} from "${mapped}";`;
  });
  // Assets carry bytes (`buffer`) instead of URLs; the loader still wants a string resolvedUrl label.
  json = patch("boot config", json, "B1-resolvedUrl-to-buffer", /"resolvedUrl": (\w+)/, '"buffer": $1, "resolvedUrl": "bundle://$1"', imports.length - 2);
  writeFileSync(join(out, "boot.generated.mjs"),
    `// GENERATED by scripts/stage.mjs from the SDK's bundler-friendly dotnet.js. Do not edit.\n${lines.join("\n")}\nexport default ${json};\n`);
}

// ---- manifest ----
const manifest = { patches: patchLog, managed };
writeFileSync(join(out, "stage-manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`staged ${managed.length} assemblies as .bin; patches: ${patchLog.join(", ")}`);
