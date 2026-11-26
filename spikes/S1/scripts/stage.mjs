// Stages the `dotnet publish` output into worker/dotnet/ for Wrangler to bundle.
//  - copies dotnet.js (loader), dotnet.runtime.js, dotnet.native.js, dotnet.native.wasm
//  - renames managed assemblies *.dll -> managed/*.bin (DEC-17/DEC-29: Wrangler's default `Data` rule)
//  - generates boot.generated.mjs (import list + boot config; the packaging task's job per spec §6.1)
//  - applies publish-time patches to the loader/runtime (spec §6.1 rule 2). Every patch asserts the
//    exact number of matches so a runtime upgrade fails loudly instead of silently un-patching.
// Usage: node scripts/stage.mjs [--config Release|Debug] [--keep-node-imports] [--raw-runtime] [--audit]
//   --config             which `dotnet publish -c <config>` output to stage (default Release)
//   --keep-node-imports  skip P5/P6 (leave the loader's Node-only import() branches intact; needs Node compat on)
//   --raw-runtime        skip P3/P4 (leave the runtime's codegen sites unpatched; for the Debug-flavour experiment)
//   --publish-dir <dir>  stage from this publish output instead of dotnet/bin/<config>/net11.0/publish
//   --webcil             assemblies are Webcil `.wasm` wrappers imported as CompiledWasm Modules; the host unwraps them
//   --icu-shard <name>   keep only icudt_<name>.dat (as .bin Data) in the boot config
//   --patches <module>   use FILE_PATCHES from this module instead of ./patches.mjs (spikes/S11 version-tolerant set)
//   --audit              rewrite the loader's non-literal import() calls to globalThis.__cfwImport (counted by the audit shim)
// (run from spikes/S1)
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { B1_PATTERN, B1_REPLACEMENT, B2_PATTERN, B2_REPLACEMENT, PATCHED_FILES, PRELUDES, applyPatch, countAssets, extractBootConfig, patchesFor } from "./patches.mjs";

const args = process.argv.slice(2);
const opt = (name) => args.includes(`--${name}`);
const config = args.includes("--config") ? args[args.indexOf("--config") + 1] : "Release";
const publish = args.includes("--publish-dir") ? args[args.indexOf("--publish-dir") + 1] : `dotnet/bin/${config}/net11.0/publish`;
const icuShard = args.includes("--icu-shard") ? args[args.indexOf("--icu-shard") + 1] : null;
const framework = join(publish, "wwwroot/_framework");
const out = "worker/dotnet";

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "managed"), { recursive: true });

const patchLog = [];

/** Replace `pattern` in `text`, asserting exactly `expected` matches (boot-config patches only; file patches live in patches.mjs). */
function patch(file, text, id, pattern, replacement, expected = 1) {
  const r = applyPatch(text, { id, file, pattern, replacement, expected });
  patchLog.push(`${id} (${file}, ${r.count}x)`);
  return r.text;
}

// ---- dotnet.js / dotnet.runtime.js / dotnet.native.js: the patch table lives in patches.mjs (shared with spikes/S11) ----
// dotnet.js is the loader template from the publish root; the other two come from the `_framework` folder.
const patchSet = args.includes("--patches") ? (await import(new URL(args[args.indexOf("--patches") + 1], `file://${process.cwd()}/`).href)).FILE_PATCHES : undefined;
const stageOptions = { keepNodeImports: opt("keep-node-imports"), rawRuntime: opt("raw-runtime"), audit: opt("audit") };
for (const name of PATCHED_FILES) {
  let t = readFileSync(join(name === "dotnet.js" ? publish : framework, name), "utf8");
  for (const p of patchesFor(name, stageOptions, patchSet)) {
    const r = applyPatch(t, p);
    patchLog.push(`${p.id} (${name}, ${r.count}x)`);
    t = r.text;
  }
  writeFileSync(join(out, name), PRELUDES[name] + t);
}

cpSync(join(framework, "dotnet.native.wasm"), join(out, "dotnet.native.wasm"));

// ---- managed assemblies -> .bin ----
const webcil = opt("webcil");
const isManaged = (f) => (webcil ? f.endsWith(".wasm") && f !== "dotnet.native.wasm" : f.endsWith(".dll"));
const managed = readdirSync(framework).filter(isManaged);
for (const f of managed) cpSync(join(framework, f), join(out, "managed", webcil ? f : f.replace(/\.dll$/, ".bin")));
const icu = readdirSync(framework).filter((f) => f.endsWith(".dat") && (!icuShard || f === `icudt_${icuShard}.dat`));
for (const f of icu) cpSync(join(framework, f), join(out, "managed", f.replace(/\.dat$/, ".bin")));
if (webcil) cpSync("worker/webcil.mjs", join(out, "webcil.mjs"));

// ---- boot.generated.mjs from the SDK-generated bundler-friendly dotnet.js ----
{
  const gen = readFileSync(join(framework, "dotnet.js"), "utf8");
  const { imports, json: bootJson } = extractBootConfig(gen);
  let json = bootJson;
  if (icuShard) {
    // keep a single ICU shard: drop the other shards' blocks from the boot config and their imports
    for (const other of imports.filter((i) => /icudt_.*\.dat$/.test(i.spec) && i.spec !== `./icudt_${icuShard}.dat`)) {
      const name = other.spec.slice(2);
      json = patch("boot config", json, `I1-drop-icu-${name}`, new RegExp(`\\{\\s*"virtualPath": "${name}",[^}]*\\},?`), "");
    }
    json = json.replace(/,(\s*\])/g, "$1");
  }
  const lines = imports
    .filter((i) => !(icuShard && /icudt_.*\.dat$/.test(i.spec) && i.spec !== `./icudt_${icuShard}.dat`))
    .map(({ clause, spec }) => {
      let mapped = spec;
      if (spec.endsWith(".dll") || spec.endsWith(".dat")) mapped = `./managed/${spec.slice(2).replace(/\.(dll|dat)$/, ".bin")}`;
      else if (webcil && spec.endsWith(".wasm") && spec !== "./dotnet.native.wasm") mapped = `./managed/${spec.slice(2)}`;
      return `import ${clause} from "${mapped}";`;
    });
  // Assets carry bytes (`buffer`) instead of URLs; the loader still wants a string resolvedUrl label.
  const assetCount = countAssets(json);
  if (webcil) {
    // Webcil wrappers arrive as WebAssembly.Module; the host unwraps the payload bytes (worker/webcil.mjs).
    json = patch("boot config", json, "B2-webcil-unwrap", B2_PATTERN, B2_REPLACEMENT, assetCount - 1);
  }
  json = patch("boot config", json, "B1-resolvedUrl-to-buffer", B1_PATTERN, B1_REPLACEMENT, assetCount - (webcil ? assetCount - 1 : 0));
  const webcilImport = webcil ? `import { unwrapWebcil as cfwUnwrapWebcil } from "./webcil.mjs";\n` : "";
  writeFileSync(join(out, "boot.generated.mjs"),
    `// GENERATED by scripts/stage.mjs from the SDK's bundler-friendly dotnet.js. Do not edit.\n${webcilImport}${lines.join("\n")}\nexport default ${json};\n`);
}

// ---- manifest ----
const manifest = { config, flags: args, patches: patchLog, managed };
writeFileSync(join(out, "stage-manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`staged ${managed.length} assemblies as .bin; patches: ${patchLog.join(", ")}`);
