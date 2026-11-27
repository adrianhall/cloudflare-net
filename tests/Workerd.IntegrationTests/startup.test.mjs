// WT-STARTUP (US-RT-01, US-RT-03, US-RT-09; DEC-15, DEC-46, DEC-75) under `cf dev`, with no_nodejs_compat / no_nodejs_compat_v2 set (the sample's config): Lazy mode starts with no
// global-scope violations (the static check of module scope over the host files, and the workerd run, which refuses timers and I/O in global scope); module scope reads no clock; the .NET
// runtime starts on the FIRST request, once per isolate, and logs `dotnet.started` with the `aot` field and nothing secret; and the local `cf workers check` startup profile is recorded as a trend.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { BUDGETS } from "../../eng/lib/budgets.mjs";
import { runCommand } from "../../eng/lib/proc.mjs";
import { moduleScopeViolations } from "./lib/scope-scan.mjs";
import { capWorkerd, ensurePublished, get, lockSummary, repoRoot, sampleDir, startWorkerd } from "./lib/fixture.mjs";

const workerFolder = join(sampleDir, "bin/worker");
/** @type {Awaited<ReturnType<typeof startWorkerd>>} */
let worker;
capWorkerd(() => worker);
before(async () => {
  await ensurePublished(sampleDir);
  worker = await startWorkerd(sampleDir); // no request yet: the runtime must not have started
}, { timeout: 900000 });
after(() => worker?.stop());

const started = (/** @type {string} */ log) => [...log.matchAll(/\{[^\n]*"msg":"dotnet\.started"[^\n]*\}/g)].map((m) => JSON.parse(m[0]));

describe("WT-STARTUP: the static check of module scope", () => {
  test("the scanner finds clock, random, timer and I/O calls at module scope and ignores them inside functions, strings and comments", () => {
    const bad = moduleScopeViolations(`const a = Math.random();\nconst b = Date.now();\nsetTimeout(() => {}, 0);\nconst c = new Date();\nawait fetch("https://x");\n`);
    assert.deepEqual(bad.map((v) => v.what), ["Math.random()", "Date.now()", "setTimeout()", "new Date()", "fetch()"]);
    assert.deepEqual(moduleScopeViolations(`function f() { return Math.random() + Date.now(); }\nconst g = () => Date.now();\nconst h = async () => await fetch("u");\nexport default { fetch(r) { return Date.now(); } };\nclass K { m() { setTimeout(f, 1); } }\n// Math.random()\nconst s = "Date.now()" + \`Math.random()\`;\nconst r = /Date\\.now\\(/;\n`), []);
  });

  test("no host file of the Worker reads the clock, draws a random number, starts a timer or does I/O while the module loads", () => {
    const files = ["worker.mjs", "host.mjs", "host-entries.mjs", "host-imports.mjs", "host-scheduler.mjs", "host-config.generated.mjs", "dotnet/boot.generated.mjs", "build-info.generated.mjs"].filter((f) => existsSync(join(workerFolder, f)));
    assert.ok(files.length >= 6, files.join(", "));
    for (const f of readdirSync(workerFolder).filter((x) => x.endsWith(".mjs") && !files.includes(x))) files.push(f); // the hook module of a test build too
    for (const f of files) assert.deepEqual(moduleScopeViolations(readFileSync(join(workerFolder, f), "utf8")), [], `${f} has a module-scope violation`);
  });
});

describe("WT-STARTUP under cf dev", () => {
  test("the worker loads with no global-scope violation and the runtime has not started: no request, no .NET init, no dotnet.started line", { timeout: 60000 }, async () => {
    const log = worker.log();
    assert.doesNotMatch(log, /Disallowed operation called within global scope|global scope|10021/i, log.slice(-600));
    assert.equal(started(log).length, 0, "no dotnet.started before the first request");
    const s = await lockSummary(worker.base);
    assert.equal(s.started, false, "the runtime is created lazily, inside the first request");
    assert.equal(s.linearBytes, null, "no wasm memory exists before the first request");
    assert.equal(s.handles, 0);
  });

  test("the first requests start the runtime ONCE: ten concurrent first requests share one start, and later requests do not start another", { timeout: 120000 }, async () => {
    const first = await Promise.all(Array.from({ length: 10 }, (_, i) => get(`${worker.base}/hello/Ada${i}`, 90000)));
    assert.deepEqual(first.map((r) => r.status), Array(10).fill(200));
    for (let i = 0; i < 5; i++) assert.equal((await get(`${worker.base}/hello/Bob`, 30000)).status, 200);
    await new Promise((r) => setTimeout(r, 300));
    const lines = started(worker.log());
    assert.equal(lines.length, 1, `exactly one dotnet.started per isolate, got ${lines.length}`);
    const s = await lockSummary(worker.base);
    assert.equal(s.started, true);
    assert.ok(s.linearBytes >= 32 * 1024 * 1024, `linear memory ${s.linearBytes}`);
  });

  test("dotnet.started carries the aot flag (false for the interpreter build) and the build stamp, and nothing else: no secret, no environment, no configuration values", { timeout: 30000 }, () => {
    const [line] = started(worker.log());
    assert.deepEqual(Object.keys(line).sort(), ["category", "level", "msg", "props"]);
    assert.equal(line.level, "info");
    assert.equal(line.category, "Cloudflare.Workers.Host");
    assert.deepEqual(Object.keys(line.props).sort(), ["aot", "build"]);
    assert.equal(line.props.aot, false);
    assert.match(line.props.build, /^[0-9a-f]{16}$/);
    const manifest = JSON.parse(readFileSync(join(workerFolder, "dotnet/stage-manifest.json"), "utf8"));
    assert.equal(manifest.aot, line.props.aot, "the logged aot field is the stage manifest's");
  });

  test("the startup profile of `cf workers check` is recorded as a trend (DEC-34: a trend and a warning, never a gate)", { timeout: 300000 }, async () => {
    const cf = join(sampleDir, "node_modules/.bin/cf");
    const build = await runCommand(cf, ["build"], { cwd: sampleDir, timeoutMs: 240000, env: process.env });
    assert.equal(build.code, 0, build.output.slice(-800));
    const profile = join(repoRoot, "artifacts", `startup-${process.pid}.cpuprofile`);
    mkdirSync(join(repoRoot, "artifacts"), { recursive: true });
    const t0 = Date.now();
    const r = await runCommand(cf, ["workers", "check", "--prebuilt", "--outfile", profile], { cwd: sampleDir, timeoutMs: 240000, env: process.env });
    const wallMs = Date.now() - t0;
    assert.equal(r.code, 0, r.output.slice(-800));
    assert.ok(existsSync(profile), "cf workers check wrote the startup CPU profile");
    const p = JSON.parse(readFileSync(profile, "utf8"));
    const cpuMs = Math.round((p.timeDeltas ?? []).reduce((/** @type {number} */ a, /** @type {number} */ b) => a + b, 0) / 1000);
    rmSync(profile, { force: true });
    const record = { at: new Date().toISOString(), sample: "HelloWorker", checkWallMs: wallMs, profileCpuMs: cpuMs, samples: (p.samples ?? []).length };
    appendFileSync(join(repoRoot, "artifacts", "startup-trend.jsonl"), JSON.stringify(record) + "\n");
    console.log(`WT-STARTUP trend: ${JSON.stringify(record)}`);
    assert.ok(Number.isFinite(cpuMs) && cpuMs >= 0);
    // Reported against the startup gate (500 ms, IMP-78); the 60 ms of the earlier S2-derived JIT band is an informational reference only, never a gate.
    console.log(`WT-STARTUP: startup profile ${cpuMs} ms against the ${BUDGETS.startupMs} ms startup gate (S2 reference, informational: JIT p95 35 ms)`);
    assert.ok(cpuMs <= BUDGETS.startupMs, `the local startup profile (${cpuMs} ms) is over the ${BUDGETS.startupMs} ms startup gate`);
  });
});
