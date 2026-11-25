// Trimmed-size matrix: publishes each S9Opt variant (none = harness only, a/b/c/d = one strategy, all) with the same
// settings as S1's hello baseline, then records per-file raw/gzip/brotli (reusing S1's `measure`), the relink flag, and
// every trim/AOT warning (IL####) the publish printed.
//   node scripts/size-matrix.mjs [variant...]      Results: results/size-<variant>.json
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { measure } from "../../S1/scripts/size-matrix.mjs";
import { writeResult } from "./results.mjs";

const VARIANTS = { none: "none", a: "a", b: "b", c: "c", d: "d", all: "all" };

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(VARIANTS);
for (const name of names) {
  const out = resolve("dotnet/out", name);
  const t0 = Date.now();
  const r = spawnSync("dotnet", ["publish", "dotnet/HelloWorker.csproj", "-c", "Release", "--nologo", "-v", "minimal", "-o", out, `-p:BaseIntermediateOutputPath=${resolve("dotnet/obj-" + name)}/`, `-p:S9Opt=${VARIANTS[name]}`], { encoding: "utf8", maxBuffer: 64 << 20 });
  const log = r.stdout + r.stderr;
  const warnings = [...new Set(log.split("\n").filter((l) => /warning (IL|CS|CA|SYSLIB)\d+/.test(l)).map((l) => l.trim().replace(/^.*?(warning)/, "$1")))];
  const res = { variant: name, S9Opt: VARIANTS[name], exit: r.status, buildSeconds: Number(((Date.now() - t0) / 1000).toFixed(1)), relinked: /Linking with emcc/.test(log), warnings, errors: log.split("\n").filter((l) => /error/i.test(l) && !/warn/.test(l)).slice(0, 5) };
  if (r.status === 0) Object.assign(res, measure(join(out, "wwwroot/_framework")));
  writeResult(`size-${name}.json`, res);
  console.log(`${name}: exit ${res.exit}, ${res.buildSeconds}s, relinked=${res.relinked}, warnings=${warnings.length}, total raw ${res.total?.raw} gzip ${res.total?.gzip}`);
}
