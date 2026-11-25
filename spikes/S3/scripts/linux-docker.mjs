// Linux check of candidate A in the official SDK image: pack the wrapper SDK, `dotnet test`, then
// `dotnet publish` (installs the wasm-tools workload inside the container first; the relink needs it).
// Works on a clean COPY of spikes/S3 (no bin/obj/.stage/out/feed) under $TMPDIR, so macOS build output cannot interfere.
// Network note: inside the container nuget.org may be unreachable (a TLS-intercepting proxy gives NU1301 UntrustedRoot).
// The host's NuGet package cache is therefore mounted read-only and used as NUGET_FALLBACK_PACKAGES, which lets the
// test restore succeed offline. The publish step needs the wasm-tools workload (network) and is reported, not required.
// Usage (from spikes/S3): node scripts/linux-docker.mjs [--image mcr.microsoft.com/dotnet/sdk:11.0]
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const image = process.argv.includes("--image") ? process.argv[process.argv.indexOf("--image") + 1] : "mcr.microsoft.com/dotnet/sdk:11.0";
const copy = join(mkdtempSync(join(tmpdir(), "s3-linux-")), "S3");

const run = (cmd, args) => {
  console.log(`$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  return r.status ?? 1;
};

let rc = run("rsync", ["-a", "--exclude", "bin/", "--exclude", "obj/", "--exclude", ".stage/", "--exclude", "out/", "--exclude", "feed/", "--exclude", ".nuget-fresh/", "--exclude", "results/", `${root}/`, `${copy}/`]);
if (rc !== 0) process.exit(rc);

const script = [
  "set -e",
  "export NUGET_FALLBACK_PACKAGES=/hostpkgs",
  "dotnet --version; uname -m; cat /etc/os-release | head -2",
  "dotnet pack sdk/Cloudflare.Workers.Sdk -c Release --nologo -v:m",
  "cd candidate-a",
  "echo '### dotnet test'; dotnet test",
  "set +e",
  "echo '### workload install wasm-tools'; dotnet workload install wasm-tools --skip-sign-check 2>&1 | tail -3",
  "echo '### dotnet publish'; dotnet publish Orders.Worker -c Release --nologo -o /tmp/pub 2>&1 | grep -v '^   /' | cut -c1-250 | tail -6",
  "ls /tmp/pub/wwwroot/_framework 2>&1 | head -20",
].join("; ");
rc = run("docker", ["run", "--rm", "-v", `${copy}:/s`, "-v", `${join(homedir(), ".nuget/packages")}:/hostpkgs:ro`, "-w", "/s", image, "bash", "-c", script]);
console.log(`docker exit ${rc}; copy at ${copy}`);
process.exit(rc);
