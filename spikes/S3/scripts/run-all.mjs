// End-to-end S3 run from a clean state (bin/obj deleted inside spikes/S3 only):
//   1. pack the wrapper SDK into ./feed
//   2. `dotnet test` for candidate A and B (counts printed)
//   3. publish: `dotnet publish`, `dotnet msbuild -t:Publish` (without and with -p:CloudflarePublish=true)
//   4. stage each publish output with the S1 stager and serve it under `cf dev` (scripts/serve-probe.mjs)
// Usage (from spikes/S3): node scripts/run-all.mjs [--skip-clean]
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
process.chdir(root);
const results = [];

function sh(label, cmd, args, { cwd = root, expectFail = false } = {}) {
  console.log(`\n### ${label}\n$ (cd ${cwd.replace(root, ".")}) ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  const lines = out.split("\n").filter((l) => !/^\s+\/usr\/local\/share\/dotnet\/packs/.test(l));
  console.log(lines.slice(-14).join("\n"));
  const ok = expectFail ? r.status !== 0 : r.status === 0;
  results.push({ label, ok, status: r.status });
  console.log(`=> exit ${r.status} (${ok ? "as expected" : "UNEXPECTED"})`);
  return { ok, out };
}

// 0. clean bin/obj/.stage/out/feed inside spikes/S3 (named directories only, found by walking)
if (!process.argv.includes("--skip-clean")) {
  const doomed = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (!statSync(p).isDirectory()) continue;
      if (["bin", "obj", ".stage", "out", "feed"].includes(name)) doomed.push(p);
      else walk(p);
    }
  })(root);
  for (const d of doomed) rmSync(d, { recursive: true, force: true });
  console.log(`cleaned: ${doomed.map((d) => d.replace(root + "/", "")).join(", ") || "(nothing)"}`);
}
mkdirSync("out", { recursive: true });

sh("pack wrapper SDK", "node", ["scripts/pack-sdk.mjs"]);

const names = { a: "candidate-a", b: "candidate-b" };
for (const [k, dir] of Object.entries(names)) {
  const cwd = join(root, dir);
  sh(`${k}: dotnet test (clean)`, "dotnet", ["test"], { cwd });
  const worker = "Orders.Worker";
  sh(`${k}: dotnet publish`, "dotnet", ["publish", worker, "-c", "Release", "--nologo", "-o", `${root}/out/${k}-publish`], { cwd });
  sh(`${k}: dotnet msbuild -t:Publish WITHOUT CloudflarePublish (expect CFW3001)`, "dotnet",
    ["msbuild", worker, "-restore", "-t:Publish", "-p:Configuration=Release", `-p:PublishDir=${root}/out/${k}-msbuild-plain/`, "-nologo", "-v:m"], { cwd, expectFail: true });
  sh(`${k}: dotnet msbuild -t:Publish -p:CloudflarePublish=true (A')`, "dotnet",
    ["msbuild", worker, "-restore", "-t:Publish", "-p:Configuration=Release", "-p:CloudflarePublish=true", `-p:PublishDir=${root}/out/${k}-msbuild/`, "-nologo", "-v:m"], { cwd });
}
let port = 8791;
for (const v of ["a-publish", "a-msbuild", "b-publish", "b-msbuild"]) {
  sh(`serve ${v} under cf dev`, "node", ["scripts/serve-probe.mjs", v, `out/${v}`, "--runner", "cf", "--port", String(port++)]);
}

console.log("\n=== SUMMARY ===");
for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.label}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
