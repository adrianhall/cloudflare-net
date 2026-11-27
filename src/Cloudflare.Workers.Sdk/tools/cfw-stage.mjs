#!/usr/bin/env node
// @ts-check
// cfw-stage: stages a `dotnet publish` output (browser-wasm) as the Worker folder (spec §9.1 packaging steps 1-3, DEC-64, DEC-76).
//   - applies the loader patch set P1-P6, P5b with exact match counts per tested runtime version (CFW2011), then the post-conditions
//     and the scheduler-hook assertions A1-A9
//   - renames managed assemblies to managed/*.bin (DEC-29), drops symbols, maps and precompressed copies
//   - generates dotnet/boot.generated.mjs from the SDK's bundler-friendly dotnet.js (B1: resolvedUrl -> buffer)
//   - copies the host files and writes host-config.generated.mjs and dotnet/stage-manifest.json (no timestamps: output is deterministic)
// Usage: node cfw-stage.mjs --publish-dir <dir> --out <dir> --runtime-version <v> --host-dir <dir>
//          [--allow-untested] [--aot] [--assembly <entry assembly name>] [--no-strip-il] [--aot-modules A;B] [--test-hooks] [--lock-timeout-ms N] [--hold-timeout-ms N] [--max-body-bytes N] [--gc-nursery-mb N] [--detailed-errors]
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkIl, summarizeIl } from "./cfw-il.mjs";
import { error, warn } from "./diag.mjs";
import { ASSERTIONS, PATCHED_FILES, PATCHES, POSTCONDITIONS, PRELUDES, applyPatch, classifyRuntime, countMatches } from "./patches.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** @param {string[]} argv */
function parseArgs(argv) {
  const flags = new Set(["allow-untested", "aot", "detailed-errors", "no-strip-il", "test-hooks"]);
  /** @type {Record<string, string | boolean>} */
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    out[key] = flags.has(key) ? true : argv[++i];
  }
  return out;
}

/**
 * Extracts the import list and the boot-config object text from the SDK-generated `_framework/dotnet.js` (bundler-friendly).
 * @param {string} generated
 */
export function extractBootConfig(generated) {
  const imports = [...generated.matchAll(/^import (.+?) from "(.+?)";$/gm)].map((m) => ({ clause: m[1], spec: m[2] }));
  if (imports.length < 5) throw new Error("unexpected SDK dotnet.js: could not find bundler-friendly imports");
  const start = generated.indexOf("/*json-start*/");
  const end = generated.indexOf("/*json-end*/");
  if (start < 0 || end < 0) throw new Error("boot config markers not found in SDK dotnet.js");
  return { imports, json: generated.slice(start + "/*json-start*/".length, end) };
}

/**
 * Stages the worker folder. Returns the failures (CFW codes) instead of exiting so tests can drive it.
 * @param {{ publishDir: string, out: string, runtimeVersion: string, hostDir: string, allowUntested?: boolean, aot?: boolean, assembly?: string, stripIl?: boolean, aotModules?: string[],
 *   testHooks?: boolean, lockTimeoutMs?: number, holdTimeoutMs?: number, maxBodyBytes?: number, maxOutboundParkMs?: number, gcNurseryMb?: number, detailedErrors?: boolean,
 *   testedFile?: string }} o
 */
export const HOOKS_START = "/*@cfw:test-hooks-start*/";
export const HOOKS_END = "/*@cfw:test-hooks-end*/";

/**
 * Removes every marked test-hooks region (markers included) from host source. Throws on an unbalanced marker.
 * @param {string} source
 */
export function stripTestHooks(source) {
  let out = source;
  for (;;) {
    const start = out.indexOf(HOOKS_START);
    if (start < 0) break;
    const end = out.indexOf(HOOKS_END, start);
    if (end < 0) throw new Error("unbalanced test-hooks marker in host source");
    out = out.slice(0, start) + out.slice(end + HOOKS_END.length);
  }
  if (out.includes(HOOKS_END)) throw new Error("unbalanced test-hooks marker in host source");
  return out;
}

export function stage(o) {
  /** @type {{ code: string, message: string, file: string }[]} */
  const errors = [];
  /** @type {{ code: string, message: string }[]} */
  const warnings = [];
  const tested = JSON.parse(readFileSync(o.testedFile ?? join(here, "data/tested-runtimes.json"), "utf8"));
  const cls = classifyRuntime(o.runtimeVersion, tested.tested);
  /** @type {Record<string, number> | null} */
  let counts = cls.baseline ? tested.counts[cls.baseline] : null;
  if (cls.status === "untested-major-minor") {
    if (!o.allowUntested) {
      errors.push({ code: "CFW2008", file: "", message: `runtime pack ${o.runtimeVersion} is not in the tested list (${tested.tested.join(", ")}); set CloudflareAllowUntestedRuntime=true to try it (patch counts are then not asserted)` });
      return { errors, warnings, patchLog: [] };
    }
    warnings.push({ code: "CFW2008", message: `runtime pack ${o.runtimeVersion} is untested; patch counts are not asserted, post-conditions stay fatal` });
    counts = null;
  } else if (cls.status === "untested-servicing") {
    warnings.push({ code: "CFW2008", message: `runtime pack ${o.runtimeVersion} is an untested servicing release; counts must equal the ${cls.baseline} baseline` });
  }

  const framework = join(o.publishDir, "wwwroot/_framework");
  const out = resolve(o.out);
  const dotnetOut = join(out, "dotnet");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(dotnetOut, "managed"), { recursive: true });

  // ---- patches, post-conditions, assertions ----
  /** @type {string[]} */
  const patchLog = [];
  /** @type {Record<string, string>} */
  const patched = {};
  for (const name of PATCHED_FILES) {
    const path = join(name === "dotnet.js" ? o.publishDir : framework, name);
    let text = readFileSync(path, "utf8");
    for (const p of PATCHES.filter((x) => x.file === name)) {
      const expected = counts ? counts[p.id] : null;
      const r = applyPatch(text, p, expected);
      if (!r.ok) errors.push({ code: "CFW2011", file: path, message: `patch ${p.id} (${p.name}) in ${name}: expected ${expected} match(es), found ${r.count}` });
      else patchLog.push(`${p.id}:${name}:${r.count}`);
      text = r.text;
    }
    text = PRELUDES[name] + text;
    patched[name] = text;
  }
  for (const pc of POSTCONDITIONS) {
    const n = countMatches(patched[pc.file], pc.forbidden);
    if (n > 0) errors.push({ code: "CFW2011", file: pc.file, message: `post-condition "${pc.id}" failed in ${pc.file}: ${n} forbidden construct(s) remain` });
  }
  if (counts) {
    for (const a of ASSERTIONS) {
      const n = countMatches(patched[a.file], new RegExp(a.pattern));
      if (n !== counts[a.id]) errors.push({ code: "CFW2011", file: a.file, message: `assertion ${a.id} (${a.name}) in ${a.file}: expected ${counts[a.id]} match(es) of /${a.pattern}/, found ${n}` });
      else patchLog.push(`${a.id}:${a.file}:${n}`);
    }
  }
  if (errors.length) return { errors, warnings, patchLog };
  for (const name of PATCHED_FILES) writeFileSync(join(dotnetOut, name), patched[name]);
  cpSync(join(framework, "dotnet.native.wasm"), join(dotnetOut, "dotnet.native.wasm"));

  // ---- managed assemblies -> .bin (DEC-29); ICU data (only present with InvariantGlobalization=false) -> .bin ----
  const files = readdirSync(framework).sort();
  const managed = files.filter((f) => f.endsWith(".dll"));
  for (const f of managed) cpSync(join(framework, f), join(dotnetOut, "managed", f.replace(/\.dll$/, ".bin")));
  for (const f of files.filter((x) => x.endsWith(".dat"))) cpSync(join(framework, f), join(dotnetOut, "managed", f.replace(/\.dat$/, ".bin")));

  // ---- IL guard (CFW2017): an interpreter bundle has the IL of every method; an AOT bundle's AOT-compiled assemblies are the IL-stripped ones ----
  const il = summarizeIl(join(dotnetOut, "managed"), managed.map((f) => f.replace(/\.dll$/, ".bin")));
  for (const e of checkIl(il, { aot: o.aot ?? false, entry: o.assembly, stripIl: o.stripIl ?? true, aotModules: o.aotModules })) errors.push({ code: "CFW2017", file: join(dotnetOut, "managed", e.name), message: e.message });
  if (errors.length) return { errors, warnings, patchLog };

  // ---- boot.generated.mjs (B1) ----
  const { imports, json } = extractBootConfig(readFileSync(join(framework, "dotnet.js"), "utf8"));
  const lines = imports.map(({ clause, spec }) => {
    const mapped = spec.endsWith(".dll") || spec.endsWith(".dat") ? `./managed/${spec.slice(2).replace(/\.(dll|dat)$/, ".bin")}` : spec;
    return `import ${clause} from "${mapped}";`;
  });
  const b1 = /"resolvedUrl": (\w+)/g;
  const assetCount = countMatches(json, b1);
  const b1Replaced = json.replace(b1, '"buffer": $1, "resolvedUrl": "bundle://$1"');
  const expectedAssets = imports.filter((i) => /\.(wasm|dll|dat)$/.test(i.spec)).length;
  if (assetCount === 0 || assetCount !== expectedAssets) {
    errors.push({ code: "CFW2011", file: "boot config", message: `patch B1 (boot-config-buffers): expected ${expectedAssets} asset entries (one per imported wasm/dll/dat), found ${assetCount}` });
    return { errors, warnings, patchLog };
  }
  patchLog.push(`B1:boot-config:${assetCount}`);
  writeFileSync(join(dotnetOut, "boot.generated.mjs"), `// GENERATED by cfw-stage.mjs from the SDK's bundler-friendly dotnet.js. Do not edit.\n${lines.join("\n")}\nexport default ${b1Replaced};\n`);

  // ---- host files and config ----
  for (const f of ["host.mjs", "host-entries.mjs", "host-imports.mjs", "host-scheduler.mjs"]) {
    const text = readFileSync(join(o.hostDir, f), "utf8");
    writeFileSync(join(out, f), o.testHooks ? text : stripTestHooks(text));
  }
  if (!o.testHooks) {
    // Post-condition (CFW2014): a production folder carries no test-hook marker or seam, whatever the host sources look like.
    for (const f of readdirSync(out).filter((x) => x.endsWith(".mjs"))) {
      if (/@cfw:test-hooks|disableLock|disableLending|testHooks\./.test(readFileSync(join(out, f), "utf8"))) errors.push({ code: "CFW2014", file: f, message: `a test-hooks seam remains in ${f} of a build without CloudflareTestHooks` });
    }
  }
  const hostConfig = {
    lockTimeoutMs: o.lockTimeoutMs ?? 30000,
    holdTimeoutMs: o.holdTimeoutMs ?? 60000,
    maxBodyBytes: o.maxBodyBytes ?? 4194304,
    maxOutboundParkMs: o.maxOutboundParkMs ?? 30000,
    gcNurseryMB: o.gcNurseryMb ?? 2,
    detailedErrors: o.detailedErrors ?? false,
    aot: o.aot ?? false,
    assembly: o.assembly ?? null,
  };
  writeFileSync(join(out, "host-config.generated.mjs"), `// GENERATED by cfw-stage.mjs from MSBuild properties. Do not edit.\nexport default ${JSON.stringify(hostConfig, null, 2)};\n`);
  if (o.testHooks) cpSync(join(o.hostDir, "../host-test/host-test-hooks.mjs"), join(out, "host-test-hooks.mjs"));
  writeFileSync(join(dotnetOut, "stage-manifest.json"), JSON.stringify({ runtime: o.runtimeVersion, runtimeStatus: cls.status, aot: o.aot ?? false, testHooks: o.testHooks ?? false, aotModules: o.aotModules ?? [], ilStripped: Object.fromEntries(Object.entries(il).filter(([, v]) => v.stripped > 0).map(([k, v]) => [k, v.stripped])), patches: patchLog, managed: managed.map((f) => f.replace(/\.dll$/, ".bin")) }, null, 2) + "\n");
  return { errors, warnings, patchLog };
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  for (const k of ["publish-dir", "out", "runtime-version", "host-dir"]) {
    if (!a[k]) {
      error("CFW2011", `cfw-stage: missing --${k}`);
      return 2;
    }
  }
  if (!existsSync(join(String(a["publish-dir"]), "dotnet.js"))) {
    error("CFW2011", `the publish directory has no dotnet.js (is it a browser-wasm publish output?)`, String(a["publish-dir"]));
    return 1;
  }
  const num = (/** @type {string} */ k) => (a[k] === undefined ? undefined : Number(a[k]));
  const r = stage({
    publishDir: String(a["publish-dir"]), out: String(a.out), runtimeVersion: String(a["runtime-version"]), hostDir: String(a["host-dir"]),
    allowUntested: a["allow-untested"] === true, testHooks: a["test-hooks"] === true, aot: a.aot === true, assembly: a.assembly === undefined ? undefined : String(a.assembly), stripIl: a["no-strip-il"] !== true, aotModules: a["aot-modules"] === undefined ? undefined : String(a["aot-modules"]).split(";").filter(Boolean).map((m) => m.replace(/\.dll$/, "")).filter((m) => m !== "aot-instances"), detailedErrors: a["detailed-errors"] === true,
    lockTimeoutMs: num("lock-timeout-ms"), holdTimeoutMs: num("hold-timeout-ms"), maxBodyBytes: num("max-body-bytes"), maxOutboundParkMs: num("max-outbound-park-ms"), gcNurseryMb: num("gc-nursery-mb"),
  });
  for (const w of r.warnings) warn(w.code, w.message);
  for (const e of r.errors) error(e.code, e.message, e.file);
  if (r.errors.length === 0) console.log(`cfw-stage: staged ${String(a.out)}; ${r.patchLog.length} patch/assertion checks ok`);
  return r.errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exit(main());
