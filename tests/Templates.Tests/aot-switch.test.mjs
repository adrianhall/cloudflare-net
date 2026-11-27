// MT-AOT-SWITCH (IMP-77, CFW2017): AOT and interpreter publishes of one project in one directory, with no clean in between. An interpreter publish after an AOT publish used to reuse the
// AOT build's IL-stripped assemblies and staged a Worker that cannot start (platform 503 / error 1102 once deployed; Mono "NIY ... <Module>:.cctor" locally). Every bundle of the sequence
// AOT, JIT, AOT, JIT must carry the right kind of assemblies and answer under `cf dev`. Needs the packed packages, wasm-tools and network access for npm and nuget.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

/** @param {boolean} aot */
async function publishMode(aot) {
  const p = await publish(project.worker, aot ? ["-p:CloudflareAot=true", "-p:CloudflareSizeBudgetKB=16384"] : ["-p:CloudflareAot=false"]);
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
});
