// ET-QUICKSTART on the TEMPLATE output (spec §14.9, P5): `dotnet new cfworker` into a temp directory, npm install, then the template's own `npm run deploy` (so its `predeploy` guard
// runs: build, bundle, Wrangler-bundle scan, build-stamp check) as Worker cfw-e2e-<runid>-quick behind its own Access application and policy (created before the deploy).
// Negative check first, before anything reaches the account: a test-hooks build pushed through the template's `predeploy` is refused with CFW2014.
// Smoke: GET /hello/Ada (and the JSON route) with the service token, anonymous is stopped by Access. Teardown in `finally` (Worker, then Access) and verification by exact name.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../../lib/proc.mjs";
import { dotnetEnv, installTemplates, newProject, run as runTool, tempDir } from "../../../tests/Templates.Tests/lib/templates.mjs";
import { parseDeployOutput, versionStartupTime } from "../lib/deploy.mjs";
import { reconcileAccess } from "../lib/access.mjs";
import { RESULTS_DIR, RUNS_DIR, hostnameFor, loadRepoEnv } from "../lib/env.mjs";
import { httpsRequest, waitFor } from "../lib/http.mjs";
import { resolveHost } from "../lib/measure.mjs";
import { RunManifest, namesFor, newRunId } from "../lib/run.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";

const MIN = 60 * 1000;

/** @param {{ log?: (l: string) => void }} [o] */
export async function quickLeg({ log = console.log } = {}) {
  loadRepoEnv();
  const runId = newRunId();
  const run = RunManifest.create(runId, RUNS_DIR, namesFor(runId, hostnameFor, "quick"));
  const names = run.names;
  log(`== P5 ET-QUICKSTART on the template output, run ${runId}: worker ${names.worker} on ${names.host}`);
  /** @type {Record<string, any>} */
  const result = { runId, worker: names.worker, host: names.host, startedAt: new Date().toISOString(), steps: {} };
  /** @type {unknown} */
  let failure = null;
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  const work = tempDir("et-quick");
  /** @type {Awaited<ReturnType<typeof installTemplates>> | undefined} */
  let templates;
  try {
    templates = await installTemplates();
    const project = await newProject(templates, work.dir, "Greeter");
    const worker = project.worker;
    const npm = await runTool("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: worker, timeoutMs: 5 * MIN });
    if (!npm.ok) throw new Error(`npm install failed:\n${npm.tail}`);
    result.steps.template = { dotnetNew: "cfworker -n Greeter", workerDir: "<temp>/Greeter/src/Greeter.Worker" };

    // ---- negative: a test-hooks build through the template's predeploy is refused (CFW2014); nothing has touched the account yet ----
    const hooks = await runCommand("npm", ["run", "predeploy"], { cwd: worker, timeoutMs: 15 * MIN, env: { ...process.env, ...dotnetEnvFor(), CloudflareTestHooks: "true" } });
    const refused = hooks.code !== 0 && /CFW2014/.test(hooks.output);
    log(`negative check: predeploy of a test-hooks build -> exit ${hooks.code}, CFW2014 ${refused ? "reported" : "NOT reported"}: ${hooks.output.split("\n").filter((l) => /CFW2014/.test(l)).slice(0, 1).join(" ").slice(0, 200)}`);
    result.steps.negativeHooksPredeploy = { exitCode: hooks.code, cfw2014: refused, line: sanitize(hooks.output.split("\n").find((l) => /CFW2014/.test(l)) ?? "") };
    if (!refused) throw new Error(`the template's predeploy did not refuse a test-hooks build with CFW2014 (exit ${hooks.code}):\n${hooks.output.split("\n").slice(-15).join("\n")}`);

    // ---- Access first, then the template's own deploy ----
    const token = await requireServiceToken();
    run.record("access-policy", names.accessPolicies[0], "planned");
    run.record("access-app", names.accessApp, "planned");
    const access = await reconcileAccess("apply", run, token.id);
    if (!access.ok) throw new Error(`cf-access-policy apply failed:\n${access.output.split("\n").slice(-15).join("\n")}`);
    run.record("access-policy", names.accessPolicies[0], "created");
    run.record("access-app", names.accessApp, "created");
    log(`access: application ${names.accessApp} and policy ${names.accessPolicies[0]} applied (before the Worker)`);
    run.record("worker", names.worker, "planned");
    run.record("custom-domain", names.host, "planned");
    const started = Date.now();
    const deploy = await runCommand("npm", ["run", "deploy"], { cwd: worker, timeoutMs: 25 * MIN, env: { ...process.env, ...dotnetEnvFor(), CloudflareTestHooks: "", CFW_WORKER_NAME: names.worker, CFW_WORKER_HOST: names.host } });
    run.record("worker", names.worker, "created");
    run.record("custom-domain", names.host, "created");
    if (deploy.code !== 0 || deploy.timedOut) throw new Error(`npm run deploy failed (exit ${deploy.code}):\n${deploy.output.split("\n").slice(-25).join("\n")}`);
    const facts = parseDeployOutput(deploy.output);
    // verify-stamp prints exactly `stamp ok: <hex>`; the template runs it twice, in predeploy and at the start of the deploy script itself.
    const stampLines = deploy.output.match(/^stamp ok: [0-9a-f]{16}$/gm) ?? [];
    const scanLine = /^cfw-scan: runtime \S+: .*, 0 finding\(s\),/m.test(deploy.output);
    if (stampLines.length < 2 || !scanLine) throw new Error(`the template's predeploy and deploy guards did not both run (stamp lines ${stampLines.length}, clean scan ${scanLine})`);
    const reported = await versionStartupTime(names.worker, worker);
    result.steps.deploy = { ...facts, deployWallMs: Date.now() - started, versionReportedStartupTimeMs: reported.startupTimeMs, stampLines: stampLines.length, cleanScan: scanLine };
    log(`deployed ${names.worker} with the template's npm run deploy: version ${facts.versionId}, startup ${facts.startupTimeMs} ms, upload ${facts.uploadRawKiB} KiB (gzip ${facts.uploadGzipKiB} KiB)`);

    // ---- smoke ----
    const ip = async () => resolveHost(names.host);
    const anon = await waitFor(async () => httpsRequest({ host: names.host, ip: await ip(), path: "/hello/Ada", timeoutMs: 30000 }), (r) => r.status === 302 || r.status === 403, { tries: 40, delayMs: 5000 });
    log(`unauthenticated: HTTP ${anon.status ?? anon.error}`);
    const checks = [
      { path: "/hello/Ada", expect: (/** @type {string} */ b) => b === "Hello, Ada!" },
      { path: "/hello/Ada/json", expect: (/** @type {string} */ b) => b === '{"message":"Hello, Ada!"}' },
    ];
    const results = [];
    for (const c of checks) {
      const r = await waitFor(async () => httpsRequest({ host: names.host, ip: await ip(), path: c.path, token, timeoutMs: 60000 }), (x) => x.status === 200, { tries: 24, delayMs: 5000 });
      const ok = r.status === 200 && c.expect(r.body);
      log(`service token ${c.path}: HTTP ${r.status} in ${Math.round(r.ms)} ms ${ok ? "ok" : "UNEXPECTED BODY"} ${String(r.body ?? "").slice(0, 60)}`);
      results.push({ path: c.path, status: r.status, ms: Math.round(r.ms), ok });
    }
    result.steps.smoke = { anonymousStatus: anon.status, results };
    if (!((anon.status === 302 || anon.status === 403) && results.every((r) => r.ok))) throw new Error("smoke checks failed");
  } catch (e) {
    failure = e;
    result.failure = sanitize(String(/** @type {any} */ (e)?.stack ?? e).split("\n").slice(0, 8).join("\n"));
    log(`!!! leg failed: ${String(e)}`);
  } finally {
    try {
      teardown = await teardownRun(run, { log });
    } catch (e) {
      log(`!!! teardown threw: ${String(e)}`);
      teardown = { ok: false, lines: [String(e)] };
    }
    templates?.cleanup();
    work.cleanup();
    result.teardown = { ok: teardown.ok, verify: teardown.lines };
    result.finishedAt = new Date().toISOString();
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `p5-quick-${runId}.json`);
    writeFileSync(file, sanitize(JSON.stringify(result, null, 2)) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !failure && teardown.ok, result };
}

/** The dotnet environment the template's npm scripts run with (no node reuse, no build servers). */
function dotnetEnvFor() {
  return { ...dotnetEnv };
}
