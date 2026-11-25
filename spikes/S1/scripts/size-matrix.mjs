// Chunk C size/relink matrix: publishes each MSBuild variant to dotnet/out/<name> (separate obj dir), then records
// per-file raw/gzip/brotli sizes of the publish output, whether the native runtime was relinked, and build time.
// Usage: node scripts/size-matrix.mjs [variant...]     (default: all). Results: out/size-<variant>.json
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { join, resolve } from "node:path";

export const MATRIX = {
  base: [],
  noconsole: ["-p:S1NoConsole=true"],
  http: ["-p:S1Extra=http"],
  uri: ["-p:S1Extra=uri"],
  json: ["-p:S1Extra=json"],
  collections: ["-p:S1Extra=collections"],
  linq: ["-p:S1Extra=linq"],
  all: ["-p:S1Extra=all"],
  // globalization (a) is `base`; (b) ICU, prebuilt native; (b2) ICU data shard; (b3) hybrid
  "icu": ["-p:S1Invariant=false"],
  "icu-efigs": ["-p:S1Invariant=false", "-p:WasmIcuDataFileName=icudt_EFIGS.dat"],
  "icu-prebuilt": ["-p:S1Invariant=false", "-p:WasmBuildNative=false"],
  "hybrid-prebuilt": ["-p:S1Invariant=false", "-p:S1Hybrid=true", "-p:WasmBuildNative=false"],
  "hybrid": ["-p:S1Invariant=false", "-p:S1Hybrid=true"],
  webcil: ["-p:S1Webcil=true"],
};

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

export function measure(frameworkDir) {
  const files = walk(frameworkDir)
    .filter((f) => !/\.(br|gz)$/.test(f))
    .map((f) => {
      const buf = readFileSync(f);
      return { file: f.slice(frameworkDir.length + 1), raw: buf.length, gzip: gzipSync(buf, { level: 9 }).length, brotli: brotliCompressSync(buf).length };
    })
    .sort((a, b) => b.raw - a.raw);
  const sum = (k) => files.reduce((a, f) => a + f[k], 0);
  return { files, total: { raw: sum("raw"), gzip: sum("gzip"), brotli: sum("brotli") } };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(MATRIX);
  mkdirSync("out", { recursive: true });
  for (const name of names) {
    const props = MATRIX[name];
    if (!props) throw new Error(`unknown variant ${name}`);
    const out = resolve("dotnet/out", name);
    const t0 = Date.now();
    const r = spawnSync("dotnet", ["publish", "dotnet/HelloWorker.csproj", "-c", "Release", "--nologo", "-v", "minimal", "-o", out, `-p:BaseIntermediateOutputPath=${resolve("dotnet/obj-" + name)}/`, ...props], { encoding: "utf8", maxBuffer: 64 << 20 });
    const log = r.stdout + r.stderr;
    const res = { variant: name, props, exit: r.status, buildSeconds: Number(((Date.now() - t0) / 1000).toFixed(1)), relinked: /Linking with emcc/.test(log), errors: log.split("\n").filter((l) => /error/i.test(l) && !/warn/.test(l)).slice(0, 5) };
    if (r.status === 0) Object.assign(res, measure(join(out, "wwwroot/_framework")));
    writeFileSync(`out/size-${name}.json`, JSON.stringify(res, null, 2));
    console.log(`${name}: exit ${res.exit}, ${res.buildSeconds}s, relinked=${res.relinked}, total raw ${res.total?.raw} gzip ${res.total?.gzip}`);
  }
}
