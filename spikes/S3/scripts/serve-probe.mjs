// Stages a published Worker with the S1 stager and host, serves it locally under workerd, and probes GET /.
//
// Reuses (never edits) the S1 pieces:
//   - ../S1/scripts/stage.mjs   (publish output -> worker/dotnet, loader patches P1..P8, boot config)
//   - ../S1/worker/{host,index,prelude,webcil}.mjs   (hand-written host shim; copied into the stage dir)
// The S1 host calls exports.Hello.Greet(name), so each candidate exposes a `Hello.Greet` [JSExport].
//
// Usage: node scripts/serve-probe.mjs <name> <publish-dir> [--runner cf|wrangler] [--port 8791]
//   <name>         stage dir name under .stage/ (e.g. a, a-prime, a-msbuild, b)
//   <publish-dir>  the `dotnet publish` output folder (contains wwwroot/_framework)
// Exit code 0 only if GET / answers 200 with the C#-computed string.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const s3 = resolve(here, "..");
const s1 = resolve(s3, "../S1");
const args = process.argv.slice(2);
const [name, publishArg] = args;
const opt = (flag, dflt) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : dflt);
const runner = opt("--runner", "cf");
const port = Number(opt("--port", "8791"));
if (!name || !publishArg) {
  console.error("usage: node scripts/serve-probe.mjs <name> <publish-dir> [--runner cf|wrangler] [--port N]");
  process.exit(2);
}
const publishDir = resolve(publishArg);
if (!existsSync(join(publishDir, "wwwroot/_framework/dotnet.js"))) {
  console.error(`not an S1-style publish output (no wwwroot/_framework/dotnet.js): ${publishDir}`);
  process.exit(2);
}

// ---- stage dir ----
const stage = join(s3, ".stage", name);
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "worker"), { recursive: true });
for (const f of ["host.mjs", "index.mjs", "prelude.mjs", "webcil.mjs"]) cpSync(join(s1, "worker", f), join(stage, "worker", f));
const release = { variant: "release", init: "lazy", nodeCompat: false, mask: false, audit: false, config: "Release" };
writeFileSync(join(stage, "worker/variant.generated.mjs"), `export default ${JSON.stringify(release)};\n`);
// cf and Wrangler are installed only in spikes/S1/node_modules (linked install strategy); borrow them read-only.
symlinkSync(join(s1, "node_modules"), join(stage, "node_modules"));
writeFileSync(join(stage, "package.json"), JSON.stringify({ name: `s3-stage-${name}`, private: true, type: "module", devDependencies: { cf: "1.0.0-rc.5", wrangler: "^4.168.0" } }));
writeFileSync(join(stage, "cloudflare.config.ts"), `import { defineConfig } from "cf/config";
export default defineConfig({
  worker: {
    name: "cfnet-s3-local",
    entrypoint: "./worker/index.mjs",
    compatibilityDate: "2026-11-17",
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
  },
});
`);

const stageRun = spawnSync("node", [join(s1, "scripts/stage.mjs"), "--config", "Release", "--publish-dir", publishDir], { cwd: stage, stdio: "inherit" });
if (stageRun.status !== 0) process.exit(stageRun.status ?? 1);

// ---- serve ----
const cmd = runner === "cf"
  ? ["npx", ["--no-install", "cf", "dev", "--port", String(port)]]
  : ["node", [join(s1, "node_modules/wrangler/bin/wrangler.js"), "dev", "worker/index.mjs", "--port", String(port),
      "--compatibility-date", "2026-11-17", "--compatibility-flags", "no_nodejs_compat", "--compatibility-flags", "no_nodejs_compat_v2"]];
console.log(`\n$ ${cmd[0]} ${cmd[1].join(" ")}   (cwd ${stage})`);
const child = spawn(cmd[0], cmd[1], { cwd: stage, stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));
const stop = () => { try { process.kill(-child.pid, "SIGTERM"); } catch {} };
process.on("exit", stop);

const deadline = Date.now() + 120_000;
let result = null;
while (Date.now() < deadline && result === null) {
  await new Promise((r) => setTimeout(r, 1000));
  try {
    const res = await fetch(`http://localhost:${port}/`);
    result = { status: res.status, body: (await res.text()).trim() };
  } catch {
    /* not up yet */
  }
}
stop();
if (result === null) {
  console.error("server did not answer within 120 s; log tail:\n" + log.split("\n").slice(-30).join("\n"));
  process.exit(1);
}
console.log(`GET / -> HTTP ${result.status}\n${result.body}`);
const ok = result.status === 200 && /sum of squares 1\.\.1000 = 333833500/.test(result.body) && /browser-wasm/.test(result.body);
console.log(ok ? `PASS (${name}, ${runner})` : `FAIL (${name}, ${runner}); log tail:\n${log.split("\n").slice(-20).join("\n")}`);
process.exit(ok ? 0 : 1);
