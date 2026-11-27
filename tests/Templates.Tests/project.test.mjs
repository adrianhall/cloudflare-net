// TT-PROJECT, TT-VSCODE and TT-AOT (spec §14.8): `dotnet new cfworker` into a temp directory, restore from the local feed, build and test with warnings as errors, publish.
// Needs the packed packages (`node eng/pack.mjs`), the .NET 11 SDK with the wasm-tools workload and network access to nuget.org (xunit, MSTest) and npm.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { MIN, build, feed, hasWasmTools, repoRoot, installTemplates, listFiles, newProject, publish, run, tempDir, test as dotnetTest, version } from "./lib/templates.mjs";

/** @type {Awaited<ReturnType<typeof installTemplates>>} */
let templates;
const work = tempDir("tt-project");
before(async () => {
  templates = await installTemplates();
}, { timeout: 6 * MIN });
after(() => {
  templates?.cleanup();
  work.cleanup();
});

/** JSON with comments (the .vscode files): drops // and /* *​/ comments outside strings. @param {string} text */
function parseJsonc(text) {
  let out = "";
  for (let i = 0, inString = false; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i];
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") while (i < text.length && text[i] !== "\n") i++;
    else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out);
}

/** The default project, generated once and used by several tests (read-only: tests that change it copy it). @type {Awaited<ReturnType<typeof newProject>> | undefined} */
let hello;
const getHello = async () => (hello ??= await newProject(templates, work.dir, "Orders"));

describe("TT-PROJECT: dotnet new cfworker", () => {
  test("the default project has the file set of spec 9.5 and nothing else", { timeout: 6 * MIN }, async () => {
    const p = await getHello();
    assert.deepEqual(listFiles(p.root), [
      ".gitignore",
      ".vscode/extensions.json",
      ".vscode/launch.json",
      ".vscode/settings.json",
      ".vscode/tasks.json",
      "Orders.slnx",
      "README.md",
      "global.json",
      "nuget.config",
      "src/Orders.Worker/.dev.vars.example",
      "src/Orders.Worker/Env.cs",
      "src/Orders.Worker/Handlers/HelloHandlers.cs",
      "src/Orders.Worker/Models.cs",
      "src/Orders.Worker/Orders.Worker.csproj",
      "src/Orders.Worker/Program.cs",
      "src/Orders.Worker/cloudflare.config.ts",
      "src/Orders.Worker/cloudflare.dotnet.ts",
      "src/Orders.Worker/package.json",
      "src/Orders.Worker/tsconfig.json",
      "tests/Orders.Tests/Fixture.cs",
      "tests/Orders.Tests/Orders.Tests.csproj",
      "tests/Orders.Tests/Tests.Xunit.cs",
    ]);
  });

  test("the pins: SDK version stamped at pack time, msbuild-sdks, the MTP runner, cf and wrangler, the compatibility date", async () => {
    const p = await getHello();
    const global = JSON.parse(readFileSync(join(p.root, "global.json"), "utf8"));
    assert.equal(global["msbuild-sdks"]["Cloudflare.Workers.Sdk"], version);
    assert.equal(global.test.runner, "Microsoft.Testing.Platform");
    assert.match(global.sdk.version, /^11\./);
    const pkg = JSON.parse(readFileSync(join(p.worker, "package.json"), "utf8"));
    assert.equal(pkg.name, "orders-worker", "npm names are lower case");
    assert.equal(pkg.devDependencies.cf, "1.0.0-rc.5");
    assert.equal(pkg.devDependencies.wrangler, "^4.168.0");
    const config = readFileSync(join(p.worker, "cloudflare.config.ts"), "utf8");
    const date = /compatibilityDate: "(\d{4}-\d\d-\d\d)"/.exec(config)?.[1] ?? "";
    assert.ok(date >= "2026-11-17", `compatibility date ${date}`);
    assert.match(config, /no_nodejs_compat/);
    assert.match(config, /"orders-worker"/);
    assert.match(readFileSync(join(p.tests, "Orders.Tests.csproj"), "utf8"), new RegExp(`Cloudflare.Workers.Testing" Version="${version.replace(/\./g, "\\.")}"`));
    assert.equal(readFileSync(join(p.root, "nuget.config"), "utf8").includes(feed), true, "the local feed is in nuget.config");
  });

  test("package.json scripts: the predeploy guard runs build, bundle, scan, the Node compat check and the stamp check, and deploy is prebuilt", async () => {
    const p = await getHello();
    const { scripts } = JSON.parse(readFileSync(join(p.worker, "package.json"), "utf8"));
    assert.equal(scripts.build, "dotnet publish -c Release");
    assert.equal(scripts.bundle, "cf build --mode production");
    assert.equal(scripts.scan, "node bin/worker.reports/tools/cfw-scan.mjs .cloudflare/output");
    assert.equal(scripts.nodecompat, "node bin/worker.reports/tools/cfw-nodecompat.mjs .cloudflare/output");
    assert.equal(scripts.dev, "cf dev");
    assert.equal(scripts.predeploy, "npm run build && npm run bundle && npm run scan && npm run nodecompat && node bin/worker.reports/tools/verify-stamp.mjs");
    assert.equal(scripts.postdeploy, "node bin/worker.reports/tools/cfw-startup.mjs .cloudflare/output", "the startup gate (CFW2002) runs after a deploy");
    assert.equal(scripts.deploy, "node bin/worker.reports/tools/verify-stamp.mjs && cf deploy --prebuilt --mode production", "deploy runs the stamp check itself: --ignore-scripts or another package manager cannot skip it");
  });

  test("the generated project builds and its tests pass, with warnings as errors", { timeout: 20 * MIN }, async () => {
    const p = await getHello();
    const b = await build(p.root);
    assert.ok(b.ok, b.tail);
    assert.match(b.output, /0 Warning\(s\)/);
    const t = await dotnetTest(p.root);
    assert.ok(t.ok, t.tail);
    assert.match(t.output, /total: 3/);
  });

  test("the build leaves the committed cloudflare.dotnet.ts unchanged, and dotnet publish produces the Worker folder with the node tools", { timeout: 25 * MIN }, async () => {
    const p = await getHello();
    const before = readFileSync(join(p.worker, "cloudflare.dotnet.ts"), "utf8");
    const r = await publish(p.worker);
    assert.ok(r.ok, r.tail);
    assert.equal(readFileSync(join(p.worker, "cloudflare.dotnet.ts"), "utf8"), before, "the initial copy shipped by the template equals what the build generates");
    for (const f of ["bin/worker/worker.mjs", "bin/worker/host.mjs", "bin/worker/dotnet/dotnet.native.wasm", "bin/worker.reports/tools/verify-stamp.mjs", "bin/worker.reports/tools/cfw-scan.mjs", "bin/worker.reports/tools/cfw-nodecompat.mjs", "bin/worker.reports/tools/cfw-startup.mjs", "bin/worker.reports/tools/diag.mjs"]) {
      assert.ok(existsSync(join(p.worker, f)), `${f} is missing after publish`);
    }
  });

  test(".gitignore covers .dev.vars, bin/worker and .cloudflare/output, and does not ignore cloudflare.dotnet.ts", async () => {
    const p = await getHello();
    const git = (/** @type {string[]} */ args) => run("git", args, { cwd: p.root, timeoutMs: MIN });
    assert.ok((await git(["init", "-q"])).ok);
    const ignored = async (/** @type {string} */ path) => (await git(["check-ignore", "-q", path])).code === 0;
    for (const path of ["src/Orders.Worker/.dev.vars", "src/Orders.Worker/bin/worker/worker.mjs", "src/Orders.Worker/.cloudflare/output/worker.js", "src/Orders.Worker/node_modules/x/index.js", "src/Orders.Worker/obj/project.assets.json", "tests/Orders.Tests/obj/Debug/x.dll", "tests/Orders.Tests/bin/Debug/net11.0/Orders.Tests.dll"]) {
      assert.equal(await ignored(path), true, `${path} must be ignored`);
    }
    for (const path of ["src/Orders.Worker/cloudflare.dotnet.ts", "src/Orders.Worker/.dev.vars.example", "global.json", "nuget.config"]) {
      assert.equal(await ignored(path), false, `${path} must not be ignored`);
    }
  });

  test("dotnet new cfworker completes with stdin closed and no terminal, without a prompt, and tells the user to run npm install (F-02)", { timeout: 4 * MIN }, async () => {
    // runCommand starts the child detached (its own session: no controlling terminal) with stdin ignored (/dev/null): a prompt would loop forever, as it did with the npm run-script post-action.
    const started = Date.now();
    const r = await run("dotnet", ["new", "cfworker", "-n", "NoTty", "--local-feed", feed, "--no-tests", "--debug:custom-hive", templates.hive], { cwd: work.dir, timeoutMs: 60 * 1000 });
    const seconds = (Date.now() - started) / 1000;
    assert.equal(r.timedOut, false, `dotnet new did not finish in 60 s:\n${r.tail}`);
    assert.equal(r.code, 0, r.tail);
    assert.ok(seconds < 60, `took ${seconds} s`);
    assert.doesNotMatch(r.output, /Invalid input|\(y\/n\)|Do you want to run/i);
    assert.match(r.output, /npm install/);
    assert.ok(existsSync(join(work.dir, "NoTty/src/NoTty.Worker/package.json")));
    const manifest = JSON.parse(readFileSync(join(repoRoot, "src/Cloudflare.Workers.Templates/templates/cfworker/.template.config/template.json"), "utf8"));
    assert.ok(!manifest.postActions.some((a) => /3A7C4B45/i.test(a.actionId)), "the template has no run-script post-action");
  });

  test("the README has the Quick start, the prerequisites and the --aot option", async () => {
    const p = await getHello();
    const readme = readFileSync(join(p.root, "README.md"), "utf8");
    assert.match(readme, /--ignore-scripts/);
    assert.match(readme, /## Local D1/);
    assert.match(readme, /LOCAL_D1_ID/);
    assert.match(readme, /CFW_D1_ID/);
    assert.match(readme, /## Quick start/);
    assert.match(readme, /wasm-tools/);
    assert.match(readme, /npm run deploy/);
    assert.match(readme, /--aot/);
  });

  test("the full variant (--durable-objects --workflow --d1, MSTest) builds with warnings as errors and its tests pass", { timeout: 25 * MIN }, async () => {
    const p = await newProject(templates, work.dir, "Shop", ["--durable-objects", "--workflow", "--d1", "--test-framework", "mstest"]);
    const files = listFiles(p.root);
    for (const f of ["src/Shop.Worker/DurableObjects/Counter.cs", "src/Shop.Worker/Workflows/OrderWorkflow.cs", "src/Shop.Worker/Migrations/0001_init.sql", "tests/Shop.Tests/Tests.MSTest.cs"]) assert.ok(files.includes(f), `${f} missing`);
    assert.ok(!files.includes("tests/Shop.Tests/Tests.Xunit.cs"));
    const env = readFileSync(join(p.worker, "Env.cs"), "utf8");
    for (const s of ["DurableObjectBinding", "WorkflowBinding", 'D1Database("app-db")']) assert.ok(env.includes(s), s);
    assert.match(readFileSync(join(p.worker, "package.json"), "utf8"), /"migrate:local": "cf d1 migrations apply 7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b --local --dir Migrations"/);
    const config = readFileSync(join(p.worker, "cloudflare.config.ts"), "utf8");
    // F-21: local versus deployed D1 follows CFW_D1_ID / CFW_D1_NAME, never CFW_WORKER_HOST.
    assert.match(config, /const DEPLOYED_D1 = Boolean\(D1_ID \|\| process\.env\.CFW_D1_NAME\);/);
    assert.match(config, /DB: DEPLOYED_D1 \? bindings\.d1\(\{ name: D1_NAME, \.\.\.\(D1_ID \? \{ id: D1_ID \} : \{\}\) \}\) : bindings\.d1\(\{ name: "app-db", id: LOCAL_D1_ID \}\)/);
    assert.doesNotMatch(config, /HOST \? bindings\.d1/);
    const localId = /const LOCAL_D1_ID = "([0-9a-f-]{36})"/.exec(config)?.[1];
    assert.ok(localId, "the local D1 id is pinned in the config");
    // F-05: `cf d1 migrations apply` takes the id, and the script uses the same one as the config.
    assert.match(readFileSync(join(p.worker, "package.json"), "utf8"), new RegExp(`"migrate:local": "cf d1 migrations apply ${localId} --local --dir Migrations"`));
    const b = await build(p.root);
    assert.ok(b.ok, b.tail);
    const t = await dotnetTest(p.root);
    assert.ok(t.ok, t.tail);
    assert.match(t.output, /total: 5/);
    assert.match(readFileSync(join(p.worker, "cloudflare.dotnet.ts"), "utf8"), /COUNTERS: bindings\.durableObject/);
  });

  test("--no-tests and --no-vscode leave those parts out and the project still builds", { timeout: 15 * MIN }, async () => {
    const p = await newProject(templates, work.dir, "Lean", ["--no-tests", "--no-vscode"]);
    const files = listFiles(p.root);
    assert.ok(!files.some((f) => f.startsWith("tests/")), "no tests directory");
    assert.ok(!files.some((f) => f.startsWith(".vscode/")), "no .vscode");
    assert.ok(!readFileSync(join(p.root, "Lean.slnx"), "utf8").includes("Tests"));
    const b = await build(p.root);
    assert.ok(b.ok, b.tail);
  });
});

describe("TT-VSCODE: the .vscode files", () => {
  test("tasks.json, launch.json, extensions.json and settings.json are valid JSON with comments", async () => {
    const p = await getHello();
    for (const f of ["tasks", "launch", "extensions", "settings"]) assert.doesNotThrow(() => parseJsonc(readFileSync(join(p.root, ".vscode", `${f}.json`), "utf8")), `${f}.json`);
  });

  test("the tasks the spec lists exist, depend on real tasks, and the debug task and launch configuration fit together", async () => {
    const p = await getHello();
    const tasks = parseJsonc(readFileSync(join(p.root, ".vscode/tasks.json"), "utf8")).tasks;
    const byLabel = new Map(tasks.map((/** @type {any} */ t) => [t.label, t]));
    for (const label of ["build", "test", "test (debug)", "publish", "cf: dev", "cf: deploy", "cf: d1 migrate (local)"]) assert.ok(byLabel.has(label), `task ${label}`);
    for (const t of tasks) for (const dep of t.dependsOn ?? []) assert.ok(byLabel.has(dep), `${t.label} depends on ${dep}`);
    const debug = /** @type {any} */ (byLabel.get("test (debug)"));
    assert.equal(debug.isBackground, true);
    assert.equal(debug.problemMatcher.background.endsPattern, "Waiting for debugger to be attached");
    assert.deepEqual(debug.args, ["run", "--project", "tests/Orders.Tests", "--", "-waitForDebugger"]);
    assert.ok(existsSync(join(p.root, debug.args[2], "Orders.Tests.csproj")), "the project of the debug task exists");
    const launch = parseJsonc(readFileSync(join(p.root, ".vscode/launch.json"), "utf8"));
    const attach = launch.configurations[0];
    assert.equal(attach.type, "coreclr");
    assert.equal(attach.request, "attach");
    assert.equal(attach.processName, "Orders.Tests");
    assert.ok(!JSON.stringify(attach).includes("pickProcess"));
    assert.equal(attach.preLaunchTask, "test (debug)");
    assert.deepEqual(parseJsonc(readFileSync(join(p.root, ".vscode/extensions.json"), "utf8")).recommendations, ["ms-dotnettools.csharp"]);
    assert.equal(parseJsonc(readFileSync(join(p.root, ".vscode/settings.json"), "utf8"))["dotnet.defaultSolution"], "Orders.slnx");
  });

  test("the commands of the tasks are real: dotnet subcommands run, the debug task starts the test host and waits for the debugger", { timeout: 10 * MIN }, async () => {
    const p = await getHello();
    const tasks = parseJsonc(readFileSync(join(p.root, ".vscode/tasks.json"), "utf8")).tasks;
    for (const t of tasks) assert.ok(["dotnet", "npm", "npx"].includes(t.command), `${t.label}: unknown command ${t.command}`);
    for (const label of ["build", "test"]) {
      const t = tasks.find((/** @type {any} */ x) => x.label === label);
      const args = label === "test" ? [...t.args, "--no-build"] : t.args;
      const r = await run(t.command, args, { cwd: p.root, timeoutMs: 10 * MIN });
      assert.ok(r.ok, `${label}: ${r.tail}`);
    }
    const debug = tasks.find((/** @type {any} */ x) => x.label === "test (debug)");
    const r = await run(debug.command, [...debug.args.slice(0, 3), "--no-build", ...debug.args.slice(3)], { cwd: p.root, timeoutMs: 40 * 1000 });
    assert.ok(r.timedOut, "the test host waits for a debugger instead of exiting");
    assert.match(r.output, /Waiting for debugger to be attached/);
  });
});

describe("TT-AOT: --aot", () => {
  test("--aot sets CloudflareAot in the Worker project, the default does not, and the README names the option", async () => {
    const plain = await getHello();
    assert.ok(!readFileSync(join(plain.worker, "Orders.Worker.csproj"), "utf8").includes("CloudflareAot"));
    const aot = await newProject(templates, work.dir, "Fast", ["--aot", "--no-tests"]);
    assert.ok(readFileSync(join(aot.worker, "Fast.Worker.csproj"), "utf8").includes("<CloudflareAot>true</CloudflareAot>"));
    assert.match(readFileSync(join(aot.root, "README.md"), "utf8"), /--aot/);
  });

  test("an --aot project publishes when the wasm-tools workload is present", { timeout: 35 * MIN }, async (t) => {
    if (!(await hasWasmTools())) return t.skip("the wasm-tools workload is not installed");
    const aot = await newProject(templates, work.dir, "FastPublish", ["--aot", "--no-tests"]);
    const r = await publish(aot.worker, [], 30 * MIN);
    assert.ok(r.ok, r.tail);
    assert.ok(existsSync(join(aot.worker, "bin/worker/worker.mjs")));
    const report = JSON.parse(readFileSync(join(aot.worker, "bin/worker.reports/size-report.json"), "utf8"));
    assert.equal(report.aot, true, "the size report records the AOT build");
  });
});
