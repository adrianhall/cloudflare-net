// Packs every Cloudflare.Workers package into artifacts/packages and purges the repo-local NuGet cache entries for them, so consumers
// (samples, tests) restore the freshly packed bits without manual cache clearing (CONTRIBUTING.md). The builds run with
// --disable-build-servers and without the shared compilation server, so no lingering process caches the old SDK and nothing machine-wide
// (`dotnet build-server shutdown`) is touched. A child that outlives the timeout is killed by PID (its whole process group).
// Usage: node eng/pack.mjs [--timeout-s N]
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./lib/proc.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const timeoutMs = (Number(process.argv[process.argv.indexOf("--timeout-s") + 1]) || 600) * 1000;
const packages = ["Cloudflare.Workers.Generators", "Cloudflare.Workers", "Cloudflare.Workers.Testing", "Cloudflare.Workers.Sdk", "Cloudflare.Workers.Templates"];

// The version is declared twice (Directory.Build.props and global.json msbuild-sdks); they must agree.
const props = readFileSync(join(root, "Directory.Build.props"), "utf8").match(/<CloudflareWorkersVersion>([^<]+)</)?.[1];
const pinned = JSON.parse(readFileSync(join(root, "global.json"), "utf8"))["msbuild-sdks"]?.["Cloudflare.Workers.Sdk"];
if (!props || props !== pinned) {
  console.error(`pack: version mismatch: Directory.Build.props=${props} global.json msbuild-sdks=${pinned}`);
  process.exit(1);
}

mkdirSync(join(root, "artifacts/packages"), { recursive: true });
for (const f of readdirSync(join(root, "artifacts/packages"))) if (/^Cloudflare\.Workers.*\.s?nupkg$/.test(f)) rmSync(join(root, "artifacts/packages", f));
for (const id of packages) {
  const args = ["pack", `src/${id}/${id}.csproj`, "-c", "Release", "--nologo", "--disable-build-servers", "-p:UseSharedCompilation=false", "-p:ContinuousIntegrationBuild=true"];
  console.log(`$ dotnet ${args.join(" ")}`);
  const r = await runCommand("dotnet", args, { cwd: root, timeoutMs, echo: true });
  if (r.code !== 0 || r.timedOut) {
    console.error(`pack: ${id} failed (${r.timedOut ? `timed out after ${timeoutMs / 1000}s, process group killed` : `exit ${r.code}`})`);
    process.exit(1);
  }
}
// Purge only our packages from the repo-local cache (named paths under artifacts/).
const cache = join(root, "artifacts/nuget-cache");
if (existsSync(cache)) for (const d of readdirSync(cache)) if (d.startsWith("cloudflare.workers")) rmSync(join(cache, d), { recursive: true, force: true });
console.log(`pack: ${packages.length} packages in artifacts/packages (version ${props})`);
