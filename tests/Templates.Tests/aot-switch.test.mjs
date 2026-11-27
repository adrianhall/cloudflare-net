// MT-AOT-SWITCH (IMP-77, CFW2017): AOT and interpreter publishes of one project in one directory, with no clean in between. An interpreter publish after an AOT publish used to reuse the
// AOT build's IL-stripped assemblies and staged a Worker that cannot start (platform 503 / error 1102 once deployed; Mono "NIY ... <Module>:.cctor" locally). Every bundle of the sequence
// AOT, JIT, AOT, JIT must carry the right kind of assemblies and answer under `cf dev`. Needs the packed packages, wasm-tools and network access for npm and nuget.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { get, startWorkerd } from "../Workerd.IntegrationTests/lib/fixture.mjs";
import { MIN, installTemplates, newProject, publish, run, tempDir } from "./lib/templates.mjs";

/** @type {Awaited<ReturnType<typeof installTemplates>>} */
let templates;
/** @type {Awaited<ReturnType<typeof newProject>>} */
let project;
const work = tempDir("wt-aot-switch");

before(async () => {
  templates = await installTemplates();
  project = await newProject(templates, work.dir, "Switcher");
  const npm = await run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: project.worker, timeoutMs: 5 * MIN });
  assert.ok(npm.ok, npm.tail);
}, { timeout: 12 * MIN });
after(() => {
  templates?.cleanup();
  work.cleanup();
});

/** @param {boolean} aot @param {string[]} [extra] */
async function publishMode(aot, extra = []) {
  const p = await publish(project.worker, [...(aot ? ["-p:CloudflareAot=true", "-p:CloudflareSizeBudgetKB=16384"] : ["-p:CloudflareAot=false"]), ...extra]);
  assert.ok(p.ok, p.tail);
  assert.doesNotMatch(p.output, /CFW2017/);
  const manifest = JSON.parse(readFileSync(join(project.worker, "bin/worker/dotnet/stage-manifest.json"), "utf8"));
  assert.equal(manifest.aot, aot);
  const stripped = Object.keys(manifest.ilStripped);
  if (aot) assert.ok(stripped.includes("System.Private.CoreLib.bin") && stripped.includes("Switcher.Worker.bin"), `AOT bundle: stripped ${stripped.join(", ")}`);
  else assert.deepEqual(stripped, [], "an interpreter bundle has no stripped assembly");
  const worker = await startWorkerd(project.worker);
  try {
    const hello = await get(`${worker.base}/hello/Ada`, 90000);
    assert.equal(hello.status, 200, `${aot ? "AOT" : "interpreter"} bundle must start: ${hello.body.slice(0, 200)}\n${worker.log().split("\n").filter((l) => /MONO|NIY|rror/.test(l)).slice(0, 4).join("\n")}`);
    assert.equal(hello.body, "Hello, Ada!");
  } finally {
    worker.stop();
  }
  return manifest;
}

describe("MT-AOT-SWITCH", () => {
  test("AOT, interpreter, AOT, interpreter in one project directory without a clean: every bundle has its own kind of assemblies and starts", { timeout: 70 * MIN }, async () => {
    for (const aot of [true, false, true, false]) await publishMode(aot);
  });

  test("dotnet publish --no-build after a mode switch: the bundle is the right kind and starts (the hook runs without the build step)", { timeout: 40 * MIN }, async () => {
    await publishMode(true);
    // The build output of the AOT publish is in place; the interpreter publish skips the build step.
    const p = await publish(project.worker, ["--no-build", "-p:CloudflareAot=false"]);
    // The mode-change hook also runs for --no-build (it hangs on PrepareForPublish), so this is a real publish, not a CFW2017 refusal.
    assert.ok(p.ok, p.tail);
    assert.match(p.output, /the build mode changed/);
    const manifest = JSON.parse(readFileSync(join(project.worker, "bin/worker/dotnet/stage-manifest.json"), "utf8"));
    assert.equal(manifest.aot, false);
    assert.deepEqual(Object.keys(manifest.ilStripped), [], "an interpreter bundle has no stripped assembly");
    const worker = await startWorkerd(project.worker);
    try {
      assert.equal((await get(`${worker.base}/hello/Ada`, 90000)).status, 200);
    } finally {
      worker.stop();
    }
    // And back: an AOT publish with --no-build after the interpreter one.
    const q = await publish(project.worker, ["--no-build", "-p:CloudflareAot=true", "-p:CloudflareSizeBudgetKB=16384"]);
    assert.ok(q.ok, q.tail);
    assert.equal(JSON.parse(readFileSync(join(project.worker, "bin/worker/dotnet/stage-manifest.json"), "utf8")).aot, true);
  });

  test("a PublishDir next to the project (proj-out beside proj) is not mistaken for a folder inside it: a mode switch leaves its other files alone", { timeout: 40 * MIN }, async () => {
    const outside = join(project.worker, "..", `${project.name}.Worker-out`) + "/";
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "not ours");
    const arg = `-p:PublishDir=${outside}`;
    const a = await publish(project.worker, ["-p:CloudflareAot=true", "-p:CloudflareSizeBudgetKB=16384", arg]);
    assert.ok(a.ok, a.tail);
    const b = await publish(project.worker, ["-p:CloudflareAot=false", arg]);
    assert.ok(b.ok, b.tail);
    assert.ok(existsSync(join(outside, "keep.txt")), "the sibling folder was removed as if it were inside the project");
    assert.equal(JSON.parse(readFileSync(join(project.worker, "bin/worker/dotnet/stage-manifest.json"), "utf8")).aot, false);
  });
});
