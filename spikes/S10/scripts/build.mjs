// S10 build: stage the S1 Release publish output as the Worker's .NET payload (worker/dotnet, git-ignored).
// Usage (from spikes/S10): node scripts/build.mjs [--refresh]
// S1's stage.mjs is invoked, not copied; it runs with cwd=S10 so it writes worker/dotnet here. The C# is S1's
// (Interop.GreetAsync = Task.Delay + JS promise; Hello.Greet = sync); S10 adds no managed code.
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";

const S1_PUBLISH = "../S1/dotnet/bin/Release/net11.0/publish";
const SNAPSHOT = "out/s1-publish";
if (process.argv.includes("--refresh") || !existsSync(SNAPSHOT)) {
  rmSync(SNAPSHOT, { recursive: true, force: true });
  mkdirSync("out", { recursive: true });
  cpSync(S1_PUBLISH, SNAPSHOT, { recursive: true });
}
const r = spawnSync("node", ["../S1/scripts/stage.mjs", "--config", "Release", "--publish-dir", SNAPSHOT], { stdio: "inherit" });
if (r.status !== 0) process.exit(r.status ?? 1);
const st = spawnSync("node", ["scripts/stamp.mjs"], { stdio: "inherit" }); // the build always carries the stamp of its own host.mjs / index.mjs bytes
if (st.status !== 0) process.exit(st.status ?? 1);
const a = spawnSync("node", ["scripts/assert-runtime.mjs"], { stdio: "inherit" });
process.exit(a.status ?? 1);
