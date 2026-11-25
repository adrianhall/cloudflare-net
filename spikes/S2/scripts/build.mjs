// Build for S2: stage the S1 host shim next to the S2 entry, then run S1's own build (dotnet publish -> stage -> cfw-scan)
// with this directory as cwd. Nothing from S1 is edited or copied into git: the staged files are git-ignored.
// Usage: node scripts/build.mjs [--no-publish]
import { cpSync } from "node:fs";
import { spawnSync } from "node:child_process";

for (const f of ["host.mjs", "prelude.mjs"]) cpSync(`../S1/worker/${f}`, `worker/${f}`);
console.log("staged S1 host.mjs + prelude.mjs into worker/ (git-ignored)");

const args = ["../S1/scripts/build.mjs", "--variant", "release", ...process.argv.slice(2)];
console.log(`\n$ node ${args.join(" ")}`);
const r = spawnSync("node", args, { stdio: "inherit" });
process.exit(r.status ?? 1);
