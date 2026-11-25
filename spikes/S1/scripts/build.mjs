// One-command build for S1: dotnet publish (Release) -> stage worker/dotnet -> cfw-scan.
// Usage: npm run build            (from spikes/S1)
import { spawnSync } from "node:child_process";

function run(cmd, args) {
  console.log(`\n$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`build failed: ${cmd} exited with ${r.status}`);
    process.exit(r.status ?? 1);
  }
}

run("dotnet", ["publish", "dotnet/HelloWorker.csproj", "-c", "Release", "--nologo", "-v", "minimal"]);
run("node", ["scripts/stage.mjs"]);
run("node", ["../shared/bin/cfw-scan.mjs", "worker", "--allow-file", "cfw-scan.allow.json"]);
console.log("\nbuild OK");
