// Packs the wrapper SDK into the local NuGet feed (spikes/S3/feed, git-ignored).
// NOTE: NuGet caches a restored package by version in ~/.nuget/packages/cloudflare.workers.sdk/<version>; after
// editing the SDK files either bump <Version> (and global.json) or delete that cache folder by hand.
// Usage: node scripts/pack-sdk.mjs      (run from spikes/S3)
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

const run = (cmd, args) => {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
};

rmSync("feed", { recursive: true, force: true });
run("dotnet", ["build-server", "shutdown"]); // MSBuild node reuse caches resolved SDK files
run("dotnet", ["pack", "sdk/Cloudflare.Workers.Sdk/Cloudflare.Workers.Sdk.csproj", "-c", "Release", "--nologo"]);
