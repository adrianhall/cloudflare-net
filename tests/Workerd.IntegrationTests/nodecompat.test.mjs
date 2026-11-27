// WT-NODECOMPAT (US-RT-09, DEC-46, CFW2010) under `cf dev`: the template's compat flags keep `process.versions.node` undefined (the loader stays on the Workers shell path); with Node compat on
// (negative test) the loader's environment detection is observed; the heuristic scan raises CFW2010 for the config that re-enables it; and the authoritative step, after `cf build`, reads the
// config the cf CLI evaluated and fails when Node compat is effectively on, which covers computed configs the scan cannot see. The negative configs live in throw-away project folders that
// link the sample's build output and node_modules.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runCommand } from "../../eng/lib/proc.mjs";
import { capWorkerd, ensurePublished, get, repoRoot, sampleDir, startWorkerd } from "./lib/fixture.mjs";
import { tool } from "../Sdk.IntegrationTests/tools/support.mjs";

const nc = await tool("cfw-nodecompat.mjs");
const toolPath = join(repoRoot, "src/Cloudflare.Workers.Sdk/tools/cfw-nodecompat.mjs");
const work = join(repoRoot, "artifacts", `wt-nodecompat-${process.pid}`);

const config = (/** @type {string} */ flags) => `import { defineConfig } from "cf/config";
import { generated } from "./cloudflare.dotnet.ts";
${flags.startsWith("COMPUTED") ? 'const flags = ["nodejs_" + "compat"];' : ""}
export default defineConfig({
  worker: {
    name: "wt-nodecompat",
    compatibilityDate: "2026-11-17",
    compatibilityFlags: ${flags.startsWith("COMPUTED") ? "[...flags]" : flags},
    entrypoint: generated.entrypoint,
    env: { ...generated.env("wt-nodecompat") },
    exports: { ...generated.exports("wt-nodecompat") },
    triggers: [...generated.triggers("wt-nodecompat")],
  },
});
`;

/** A project folder that has its own config and shares the sample's published Worker folder and node_modules. @param {string} name @param {string} flags */
function project(name, flags) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  for (const f of ["package.json", "cloudflare.dotnet.ts"]) cpSync(join(sampleDir, f), join(dir, f));
  symlinkSync(join(sampleDir, "node_modules"), join(dir, "node_modules"));
  symlinkSync(join(sampleDir, "bin"), join(dir, "bin"));
  writeFileSync(join(dir, "cloudflare.config.ts"), config(flags));
  return dir;
}

const OFF = '["no_nodejs_compat", "no_nodejs_compat_v2"]';
/** @type {Awaited<ReturnType<typeof startWorkerd>> | undefined} */
let worker;
capWorkerd(() => worker);
before(async () => {
  await ensurePublished(sampleDir);
  rmSync(work, { recursive: true, force: true });
}, { timeout: 900000 });
after(() => {
  worker?.stop();
  rmSync(work, { recursive: true, force: true });
});

describe("WT-NODECOMPAT", () => {
  test("the template's flags: process.versions.node is undefined in the Worker and the .NET runtime starts on the shell path", { timeout: 120000 }, async () => {
    worker = await startWorkerd(sampleDir);
    const env = JSON.parse((await get(`${worker.base}/__cfw/node-env`, 15000)).body);
    assert.equal(env.node, null, "process.versions.node must be undefined with no_nodejs_compat");
    assert.equal(env.processDefined, false);
    const hello = await get(`${worker.base}/hello/Ada`, 60000);
    assert.equal(hello.status, 200);
    assert.equal(hello.body, "Hello, Ada!");
    worker.stop();
    worker = undefined;
  });

  test("negative: with nodejs_compat on, Node is detected (process.versions.node is defined) and the loader's behaviour is observed", { timeout: 180000 }, async () => {
    const dir = project("on", '["nodejs_compat"]');
    worker = await startWorkerd(dir);
    const env = JSON.parse((await get(`${worker.base}/__cfw/node-env`, 15000)).body);
    assert.equal(typeof env.node, "string", `with Node compat on the Worker sees Node: ${JSON.stringify(env)}`);
    // S1 (DEC-46): with Node compat on the loader takes its Node paths; combined with the P5/P6 import patches it fails (process.exit). Record what this runtime does.
    const hello = await get(`${worker.base}/hello/Ada`, 60000).catch((e) => ({ status: 0, body: String(e), headers: new Headers() }));
    console.log(`WT-NODECOMPAT negative: process.versions.node=${env.node}; GET /hello/Ada -> HTTP ${hello.status} ${String(hello.body).slice(0, 80)}`);
    assert.notEqual(`${hello.status}:${hello.body}`, "200:Hello, Ada!", "the Node paths are not the supported configuration: a Worker with Node compat on must not run as if it were off");
    worker.stop();
    worker = undefined;
  });

  test("the heuristic scan raises CFW2010 for the config that re-enables Node compat and is silent for the template's", () => {
    assert.match(nc.scanConfigText(config('["nodejs_compat"]')), /enables nodejs_compat/);
    assert.equal(nc.scanConfigText(config(OFF)), null);
  });

  test("authoritative step: after cf build, the evaluated config is read; Node compat on fails with CFW2010, even for a computed config the scan cannot see", { timeout: 300000 }, async () => {
    const cases = [
      { name: "ok", flags: OFF, exit: 0 },
      { name: "explicit", flags: '["nodejs_compat"]', exit: 1 },
      { name: "omitted", flags: "[]", exit: 1 },
      { name: "computed", flags: "COMPUTED", exit: 1 },
    ];
    for (const c of cases) {
      const dir = project(`build-${c.name}`, c.flags);
      const build = await runCommand(join(dir, "node_modules/.bin/cf"), ["build"], { cwd: dir, timeoutMs: 240000, env: process.env });
      assert.equal(build.code, 0, `cf build (${c.name}):\n${build.output.slice(-1500)}`);
      const check = await runCommand("node", [toolPath, join(dir, ".cloudflare/output")], { cwd: dir, timeoutMs: 30000 });
      assert.equal(check.code, c.exit, `${c.name}: ${check.output}`);
      if (c.exit === 1) assert.match(check.output, /error CFW2010: Node compat is effectively on/);
      if (c.name === "computed") assert.equal(nc.scanConfigText(readFileSync(join(dir, "cloudflare.config.ts"), "utf8")), null, "the heuristic scan cannot see a computed config");
    }
  });
});
