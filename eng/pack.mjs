// Packs every Cloudflare.Workers package into artifacts/packages and purges the repo-local NuGet cache entries for
// them, so consumers (samples, tests) restore the freshly packed bits without manual cache clearing (CONTRIBUTING.md).
// Usage: node eng/pack.mjs [--timeout-s N]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const timeoutMs = (Number(process.argv[process.argv.indexOf("--timeout-s") + 1]) || 600) * 1000;
const packages = ["Cloudflare.Workers.Generators", "Cloudflare.Workers", "Cloudflare.Workers.Sdk"];

function run(cmd, args, label) {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit", timeout: timeoutMs, killSignal: "SIGKILL" });
  if (r.error || r.status !== 0) {
    console.error(`pack: ${label} failed (${r.error?.message ?? `exit ${r.status}`})`);
    process.exit(1);
  }
}

// The version is declared twice (Directory.Build.props and global.json msbuild-sdks); they must agree.
const props = readFileSync(join(root, "Directory.Build.props"), "utf8").match(/<CloudflareWorkersVersion>([^<]+)</)?.[1];
const pinned = JSON.parse(readFileSync(join(root, "global.json"), "utf8"))["msbuild-sdks"]?.["Cloudflare.Workers.Sdk"];
if (!props || props !== pinned) {
  console.error(`pack: version mismatch: Directory.Build.props=${props} global.json msbuild-sdks=${pinned}`);
  process.exit(1);
}

mkdirSync(join(root, "artifacts/packages"), { recursive: true });
for (const f of readdirSync(join(root, "artifacts/packages"))) if (/^Cloudflare\.Workers.*\.s?nupkg$/.test(f)) rmSync(join(root, "artifacts/packages", f));
// MSBuild node reuse caches resolved SDK files.
spawnSync("dotnet", ["build-server", "shutdown"], { cwd: root, stdio: "ignore", timeout: 60000 });
for (const id of packages) run("dotnet", ["pack", `src/${id}/${id}.csproj`, "-c", "Release", "--nologo", "-p:ContinuousIntegrationBuild=true"], id);
// Purge only our packages from the repo-local cache (named paths under artifacts/).
const cache = join(root, "artifacts/nuget-cache");
if (existsSync(cache)) for (const d of readdirSync(cache)) if (d.startsWith("cloudflare.workers")) rmSync(join(cache, d), { recursive: true, force: true });
spawnSync("dotnet", ["build-server", "shutdown"], { cwd: root, stdio: "ignore", timeout: 60000 });
console.log(`pack: ${packages.length} packages in artifacts/packages (version ${props})`);
