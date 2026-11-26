// Publishes the tiny B1 project once per runtime-pack version so the SDK-generated bundler-friendly dotnet.js (the input of
// the B1 boot-config patch) and, for .NET 11 with InvariantGlobalization, the relinked Emscripten glue exist under out/.
// Local only. Packs are read from the SDK `packs/` folder and the NuGet cache; nothing is downloaded or modified.
//   node scripts/build-inputs.mjs [10.0.9] [10.0.14] [11.0.0]
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const BUILDS = {
  "10.0.9": { tfm: "net10.0", runtime: "10.0.9" },
  "10.0.14": { tfm: "net10.0", runtime: "10.0.14" },
  "11.0.0": { tfm: "net11.0", runtime: "" },
};
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(BUILDS);
for (const v of wanted) {
  const b = BUILDS[v];
  if (!b) throw new Error(`unknown version ${v}`);
  const dir = join(root, "out", `b1-${v}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(root, "b1/B1.csproj"), join(dir, "B1.csproj"));
  cpSync(join(root, "b1/Program.cs"), join(dir, "Program.cs"));
  const r = spawnSync("dotnet", ["publish", "-c", "Release", "--nologo", "-v", "minimal", `-p:S11Tfm=${b.tfm}`, `-p:S11Runtime=${b.runtime}`], { cwd: dir, encoding: "utf8", maxBuffer: 64 << 20 });
  const log = (r.stdout + r.stderr).split("\n").filter((l) => /error|warning NETSDK|without optimizations|Linking with emcc/.test(l)).slice(0, 4).join(" | ");
  const published = join(dir, "bin/Release", b.tfm, "publish/wwwroot/_framework/dotnet.js");
  console.log(`${v}: exit ${r.status}, ${existsSync(published) ? "dotnet.js generated" : "NO dotnet.js"}${log ? " | " + log : ""}`);
  if (r.status !== 0) process.exitCode = 1;
}
