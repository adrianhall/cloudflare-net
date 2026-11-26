// Shared pieces of the S11 harness: target discovery (runtime-pack file sets), S10 assertion extraction, excerpts.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "..");
export const REPO = resolve(ROOT, "../..");
const NUGET_MONO = join(homedir(), ".nuget/packages/microsoft.netcore.app.runtime.mono.browser-wasm");
const SDK_PACKS = "/usr/local/share/dotnet/packs";
const nativeDir = (packRoot) => join(packRoot, "runtimes/browser-wasm/native");

/** Home directory -> ~, repo -> <repo> (results must not contain absolute home paths). */
export function sanitize(text) {
  return String(text).replaceAll(REPO, "<repo>").replaceAll(homedir(), "~");
}

export const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 10);

const publishOf = (v, tfm) => join(ROOT, "out", `b1-${v}`, "bin/Release", tfm, "publish");

/**
 * The runtime-pack file sets under test. `files` are the three JS files S1's stage step patches; `b1` is the
 * SDK-generated bundler-friendly dotnet.js (B1 input; produced by scripts/build-inputs.mjs, not a runtime-pack file).
 * dotnet.js and dotnet.runtime.js come from the publish output, exactly where stage.mjs reads them (publish root / _framework);
 * their hashes are compared with the pack's to show nothing in between changes them.
 */
export function targets() {
  const out = [];
  const mono = (v, packRoot, tfm, glue) => {
    const pub = publishOf(v, tfm);
    const pack = nativeDir(packRoot);
    const relinked = join(pub, "wwwroot/_framework/dotnet.native.js");
    return {
      id: glue === "relinked" ? `${v} relinked glue` : `${v} prebuilt glue`,
      version: v,
      flavour: "Mono single-thread (DEC-01/02 target)",
      glue,
      informational: false,
      files: {
        "dotnet.js": join(pub, "dotnet.js"),
        "dotnet.runtime.js": join(pub, "wwwroot/_framework/dotnet.runtime.js"),
        "dotnet.native.js": glue === "relinked" ? relinked : join(pack, "dotnet.native.js"),
      },
      packFiles: { "dotnet.js": join(pack, "dotnet.js"), "dotnet.runtime.js": join(pack, "dotnet.runtime.js") },
      b1: join(pub, "wwwroot/_framework/dotnet.js"),
    };
  };
  out.push(mono("10.0.9", join(NUGET_MONO, "10.0.9"), "net10.0", "prebuilt"));
  out.push(mono("10.0.14", join(NUGET_MONO, "10.0.14"), "net10.0", "prebuilt"));
  out.push(mono("11.0.0", join(SDK_PACKS, "Microsoft.NETCore.App.Runtime.Mono.browser-wasm/11.0.0"), "net11.0", "prebuilt"));
  out.push(mono("11.0.0", join(SDK_PACKS, "Microsoft.NETCore.App.Runtime.Mono.browser-wasm/11.0.0"), "net11.0", "relinked"));
  for (const [name, dir] of [
    ["11.0.0 Mono multithread pack", "Microsoft.NETCore.App.Runtime.Mono.multithread.browser-wasm/11.0.0"],
    ["11.0.0 CoreCLR pack", "Microsoft.NETCore.App.Runtime.browser-wasm/11.0.0"],
  ]) {
    const n = nativeDir(join(SDK_PACKS, dir));
    out.push({
      id: name, version: "11.0.0", flavour: name, glue: "prebuilt", informational: true,
      files: { "dotnet.js": join(n, "dotnet.js"), "dotnet.runtime.js": join(n, "dotnet.runtime.js"), "dotnet.native.js": join(n, "dotnet.native.js") },
      packFiles: {}, b1: null,
    });
  }
  return out;
}

/** Short excerpt of `text` around the first match of `anchor` (RegExp), or null. */
export function excerpt(text, anchor, before = 50, after = 110) {
  const m = anchor.exec(text);
  if (!m) return null;
  return text.slice(Math.max(0, m.index - before), m.index + after).replace(/\s+/g, " ");
}

/**
 * Reads S10's scheduler-hook layout assertions (A1-A6) from `spikes/S10/scripts/assert-runtime.mjs` by parsing its
 * `expect("file", "id", "pattern", count);` calls, so S11 evaluates exactly what S10 asserts and follows later edits.
 * (The script is an executable with side effects, so it cannot be imported; S10 is read, never modified.)
 */
export function loadS10Assertions() {
  const file = join(REPO, "spikes/S10/scripts/assert-runtime.mjs");
  const src = readFileSync(file, "utf8");
  const lines = src.split("\n");
  const re = /^expect\("([^"]+)",\s*"([^"]+)",\s*("(?:[^"\\]|\\.)*"),\s*(\d+)\);/;
  const list = [];
  lines.forEach((line, i) => {
    const m = re.exec(line);
    if (m) list.push({ file: m[1], id: m[2], pattern: JSON.parse(m[3]), expected: Number(m[4]), source: `spikes/S10/scripts/assert-runtime.mjs:${i + 1}` });
  });
  return list;
}

export { existsSync };
