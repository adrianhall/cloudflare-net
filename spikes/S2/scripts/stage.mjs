// Thin forwarder: S1's build.mjs runs `node scripts/stage.mjs ...` relative to its cwd, which is this directory.
// The real stager is S1's (unchanged); it reads dotnet/bin/... and writes worker/dotnet/ relative to cwd.
import { spawnSync } from "node:child_process";
const r = spawnSync("node", ["../S1/scripts/stage.mjs", ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 1);
