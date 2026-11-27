// WT-QUICKSTART (spec §14.8): the Quick start of the generated README, end to end on the local runtime: template -> npm install -> publish -> `cf dev` -> curl.
// Also: a fresh clone (no build output) loads cloudflare.config.ts. Needs the packed packages, wasm-tools, and network access for npm and nuget.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { get, startWorkerd } from "../Workerd.IntegrationTests/lib/fixture.mjs";
import { MIN, installTemplates, newProject, publish, run, tempDir } from "./lib/templates.mjs";

/** @type {Awaited<ReturnType<typeof installTemplates>>} */
let templates;
/** @type {Awaited<ReturnType<typeof newProject>>} */
let project;
/** @type {Awaited<ReturnType<typeof startWorkerd>> | undefined} */
let worker;
const work = tempDir("wt-quickstart");

before(async () => {
  templates = await installTemplates();
  project = await newProject(templates, work.dir, "Greeter");
}, { timeout: 8 * MIN });
after(() => {
  worker?.stop();
  templates?.cleanup();
  work.cleanup();
});

describe("WT-QUICKSTART", () => {
  test("a fresh clone has no build output, yet cloudflare.config.ts loads (the committed cloudflare.dotnet.ts is there)", { timeout: 6 * MIN }, async () => {
    assert.equal(existsSync(join(project.worker, "bin")), false, "fresh: no build output");
    const npm = await run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: project.worker, timeoutMs: 5 * MIN });
    assert.ok(npm.ok, npm.tail);
    const probe = `const m = await import("./cloudflare.config.ts"); const w = m.default.worker; console.log(JSON.stringify({ name: w.name, entrypoint: w.entrypoint, date: w.compatibilityDate, env: Object.keys(w.env) }));`;
    const r = await run("node", ["--input-type=module", "-e", probe], { cwd: project.worker, timeoutMs: MIN });
    assert.ok(r.ok, r.tail);
    const loaded = JSON.parse(r.output.trim().split("\n").at(-1) ?? "{}");
    assert.equal(loaded.name, "greeter-worker");
    assert.equal(loaded.entrypoint, "./bin/worker/worker.mjs");
    assert.deepEqual(loaded.env, ["GREETING"]);
  });

  test("dotnet publish, cf dev and curl: GET /hello/Ada answers, the JSON route answers, an unknown route is 404", { timeout: 25 * MIN }, async () => {
    const p = await publish(project.worker);
    assert.ok(p.ok, p.tail);
    worker = await startWorkerd(project.worker);
    const hello = await get(`${worker.base}/hello/Ada`, 60000);
    assert.equal(hello.status, 200);
    assert.equal(hello.body, "Hello, Ada!");
    const json = await get(`${worker.base}/hello/Ada/json`, 30000);
    assert.equal(json.body, '{"message":"Hello, Ada!"}');
    assert.equal((await get(`${worker.base}/nothing`, 30000)).status, 404);
    assert.ok(readFileSync(join(project.worker, "bin/worker/worker.mjs"), "utf8").length > 0);
  });

  test("npm run predeploy passes on a production build and refuses a test-hooks build with CFW2014 (the guard of npm run deploy)", { timeout: 40 * MIN }, async () => {
    const hooks = await run("npm", ["run", "predeploy"], { cwd: project.worker, timeoutMs: 15 * MIN, env: { CloudflareTestHooks: "true" } });
    assert.equal(hooks.ok, false, "a test-hooks build must not pass predeploy");
    assert.match(hooks.output, /CFW2014/);
    const clean = await run("npm", ["run", "predeploy"], { cwd: project.worker, timeoutMs: 15 * MIN, env: { CloudflareTestHooks: "" } });
    assert.ok(clean.ok, clean.tail);
    assert.match(clean.output, /stamp ok: [0-9a-f]+/);
    assert.match(clean.output, /0 finding\(s\)/);
    assert.match(clean.output, /cfw-nodecompat: .*Node compat is off/);
  });

  test("npm run deploy refuses a test-hooks build even with --ignore-scripts (the deploy script checks the stamp itself)", { timeout: 40 * MIN }, async () => {
    // Build a hooks Worker folder by hand (the scripts of predeploy are skipped on purpose), then ask for a deploy without credentials: it must stop at the stamp check.
    const hooks = await publish(project.worker, ["-p:CloudflareTestHooks=true"]);
    assert.ok(hooks.ok, hooks.tail);
    const r = await run("npm", ["run", "deploy", "--ignore-scripts"], { cwd: project.worker, timeoutMs: 5 * MIN, env: { CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" } });
    assert.equal(r.ok, false);
    assert.match(r.output, /CFW2014/);
    assert.doesNotMatch(r.output, /Current Version ID/);
  });
});
