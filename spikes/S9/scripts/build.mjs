// Build for S9: S1's own build (dotnet publish -> stage -> cfw-scan) run with this directory as cwd.
// Nothing is copied from S1 into git: S1's stager is reached through scripts/stage.mjs (forwarder).
// Usage: node scripts/build.mjs [--no-publish]
import { spawnSync } from "node:child_process";

const args = ["../S1/scripts/build.mjs", "--variant", "release", ...process.argv.slice(2)];
console.log(`$ node ${args.join(" ")}`);
const r = spawnSync("node", args, { stdio: "inherit" });
process.exit(r.status ?? 1);
