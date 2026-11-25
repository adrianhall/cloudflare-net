// End-to-end S3 run from a clean state (bin/obj deleted inside spikes/S3 only):
//   1. pack the wrapper SDK into ./feed
//   2. `dotnet test` for candidate A and B (counts printed)
//   3. publish: `dotnet publish`, `dotnet msbuild -t:Publish` (without and with -p:CloudflarePublish=true)
//   4. stage each publish output with the S1 stager and serve it under `cf dev` (scripts/serve-probe.mjs)
//   5. SDK guard / edge cases: CFW3002 (`-r`), CFW3002/3003 (RID in the project body), `--no-build`/`--no-restore`
//   6. VS Code debug-wait task: the exact task command must print its "waiting" line LIVE (scripts/stamp-run.mjs)
// The trimmed, path-sanitised log is written to results/run-all.log (tracked; see results/README.md).
// Usage (from spikes/S3): node scripts/run-all.mjs [--skip-clean]
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
process.chdir(root);
const results = [];
const logLines = [];
const origLog = console.log;
// Everything printed is also kept for results/run-all.log, with absolute paths replaced.
console.log = (...a) => { const t = a.join(" "); logLines.push(t); origLog(t); };
const sanitise = (t) => t.split(root).join("<S3>").split(homedir()).join("~").replace(/\/(var|private\/var)\/folders\/[^\s]*/g, "<tmp>")
  .replace(/in \d+ ms/g, "in N ms").replace(/\(\d+ms\)/g, "(Nms)");

function sh(label, cmd, args, { cwd = root, expectFail = false, expectOutput = null, tail = 14 } = {}) {
  console.log(`\n### ${label}\n$ (cd ${cwd.replace(root, ".")}) ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  const lines = out.split("\n").filter((l) => !/^\s+\/usr\/local\/share\/dotnet\/packs/.test(l));
  console.log(lines.slice(-tail).join("\n"));
  let ok = expectFail ? r.status !== 0 : r.status === 0;
  if (expectOutput && !expectOutput.test(out)) ok = false;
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

// 5. SDK guards and unsupported combinations (all on candidate A unless noted)
{
  const a = join(root, "candidate-a");
  sh("guard: dotnet publish -r osx-arm64 (expect CFW3002)", "dotnet", ["publish", "Orders.Worker", "-c", "Release", "-r", "osx-arm64", "--nologo", "-o", `${root}/out/a-rid`],
    { cwd: a, expectFail: true, expectOutput: /CFW3002/, tail: 3 });
  const probe = join(root, "probe-bodyrid");
  sh("guard: RuntimeIdentifier=browser-wasm in the project body, dotnet build (expect CFW3003)", "dotnet", ["build", "-p:Body=wasm", "--nologo"], { cwd: probe, expectFail: true, expectOutput: /CFW3003/, tail: 3 });
  sh("guard: RuntimeIdentifier=osx-arm64 in the project body, dotnet publish (expect CFW3002)", "dotnet", ["publish", "-p:Body=host", "-c", "Release", "--nologo"], { cwd: probe, expectFail: true, expectOutput: /CFW3002/, tail: 3 });
  sh("PublishRuntimeIdentifier, global RuntimeIdentifier (plain SDK probe): RID wins", "dotnet",
    ["publish", "-p:RuntimeIdentifier=osx-arm64", "-p:PublishRuntimeIdentifier=browser-wasm", "-c", "Release", "-getProperty:RuntimeIdentifier"], { cwd: join(root, "probe-pubrid"), expectOutput: /^osx-arm64$/m, tail: 2 });
  sh("PublishRuntimeIdentifier, RuntimeIdentifier in the project body (plain SDK probe): PublishRuntimeIdentifier WINS", "dotnet",
    ["publish", "-p:BodyRid=true", "-c", "Release", "-getProperty:RuntimeIdentifier"], { cwd: join(root, "probe-pubrid"), expectOutput: /^browser-wasm$/m, tail: 2 });
  sh("unsupported: dotnet build, then dotnet publish --no-build (expect NETSDK1047)", "dotnet", ["build", "Orders.Worker", "-c", "Release", "--nologo"], { cwd: a, tail: 2 });
  sh("  ... publish --no-build", "dotnet", ["publish", "Orders.Worker", "-c", "Release", "--no-build", "--nologo", "-o", `${root}/out/a-nobuild`], { cwd: a, expectFail: true, expectOutput: /NETSDK1047/, tail: 2 });
  sh("  ... publish --no-restore (assets are host-RID)", "dotnet", ["publish", "Orders.Worker", "-c", "Release", "--no-restore", "--nologo", "-o", `${root}/out/a-norestore`], { cwd: a, expectFail: true, expectOutput: /NETSDK1047/, tail: 2 });
  sh("  ... plain dotnet publish afterwards works (restores for browser-wasm)", "dotnet", ["publish", "Orders.Worker", "-c", "Release", "--nologo", "-o", `${root}/out/a-publish-again`], { cwd: a, tail: 2 });
  sh("  ... dotnet build --no-restore afterwards fails (assets are browser-wasm)", "dotnet", ["build", "Orders.Worker", "-c", "Release", "--no-restore", "--nologo"], { cwd: a, expectFail: true, expectOutput: /NETSDK1047/, tail: 2 });
  sh("  ... plain dotnet test afterwards works (re-restores for the host)", "dotnet", ["test"], { cwd: a, tail: 4 });
}

// 6. The VS Code debug-wait task: run its exact command with timestamps; the waiting line must arrive live.
for (const c of ["candidate-a", "candidate-b"]) {
  sh(`debug-wait task (${c}): 'dotnet run --project Orders.Tests -- -waitForDebugger' prints the waiting line live`, "node",
    ["../scripts/stamp-run.mjs", "--kill-after", "12", "--ps", "Orders.Tests", "--", "dotnet", "run", "--project", "Orders.Tests", "--", "-waitForDebugger"],
    { cwd: join(root, c), expectOutput: /\[\+\s*\d{1,5} ms\] Waiting for debugger to be attached[\s\S]*<ps while waiting>[\s\S]*Orders\.Tests -waitForDebugger[\s\S]*<killing after/, tail: 8 });
}
sh("contrast: 'dotnet test' (MTP) prints nothing until it ends", "node",
  ["../scripts/stamp-run.mjs", "--kill-after", "12", "--ps", "Orders.Tests", "--env", "TESTINGPLATFORM_WAIT_ATTACH_DEBUGGER=1", "--", "dotnet", "test", "--project", "Orders.Tests"],
  { cwd: join(root, "candidate-a"), expectOutput: /<ps while waiting>[\s\S]*Orders\.Tests[\s\S]*<killing after 12 s>/, tail: 10 });

console.log("\n=== SUMMARY ===");
for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.label}`);
mkdirSync("results", { recursive: true });
writeFileSync("results/run-all.log", sanitise(logLines.join("\n")) + "\n");
process.exit(results.every((r) => r.ok) ? 0 : 1);
