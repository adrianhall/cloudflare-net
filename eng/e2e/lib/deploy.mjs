// Publishing, the Wrangler-bundle scan, the predeploy stamp check, the Access-first deploy and the smoke checks (ET-QUICKSTART, spec §14.9).
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../../lib/proc.mjs";
import { reconcileAccess } from "./access.mjs";
import { SAMPLE_DIR, REPO_ROOT, loadRepoEnv } from "./env.mjs";
import { httpsRequest, waitFor } from "./http.mjs";
import { OWNED_NAME } from "./run.mjs";
import { resolveHost } from "./measure.mjs";

const MIN = 60 * 1000;
const SCAN_TOOL = join(REPO_ROOT, "src/Cloudflare.Workers.Sdk/tools/cfw-scan.mjs");

/** @param {string} label @param {Awaited<ReturnType<typeof runCommand>>} r */
function must(label, r) {
  if (r.code !== 0 || r.timedOut) throw new Error(`${label} failed (exit ${r.code}${r.timedOut ? ", timed out" : ""}):\n${r.output.split("\n").slice(-25).join("\n")}`);
  return r.output;
}

/**
 * Refuses to deploy a test-hooks build (CFW2014): the hook module can switch the per-isolate call lock off. Called before `cf deploy`.
 * @param {string} [workerDir]
 */
export function assertNotHooksBuild(workerDir = join(SAMPLE_DIR, "bin/worker")) {
  const manifest = join(workerDir, "dotnet/stage-manifest.json");
  const flagged = existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).testHooks === true;
  if (flagged || existsSync(join(workerDir, "host-test-hooks.mjs"))) {
    throw new Error(`CFW2014: ${workerDir} is a test-hooks build (CloudflareTestHooks=true) and must never be deployed; republish without it`);
  }
}

/** Publishes the sample (Release) and returns the output tail. */
export async function publishSample(log = console.log, dir = SAMPLE_DIR, extraArgs = []) {
  // A JIT publish after an AOT publish of the same project can reuse the AOT build's IL-stripped assemblies (the wasm publish steps are incremental and key on
  // timestamps): the Worker then dies when the runtime loads (Mono "NIY ... <Module>:.cctor"; the platform answers 503, error code 1102, "exceeded memory"),
  // and the stamp does not notice. The e2e legs always publish from clean publish intermediates (IMP-77).
  for (const stale of [["bin", "Release", "net11.0", "publish"], ["obj", "Release", "net11.0", "wasm"], ["obj", "Release", "net11.0", "linked"]]) rmSync(join(dir, ...stale), { recursive: true, force: true });
  const out = must("dotnet publish", await runCommand("dotnet", ["publish", "-c", "Release", "--nologo", ...extraArgs], { cwd: dir, timeoutMs: 15 * MIN }));
  const report = /cfw-report: (.*)/.exec(out)?.[1] ?? "";
  log(`published: ${report}`);
  return { report };
}

/** `cf build`, then `cfw-scan` on the Wrangler output with the reviewed allow list (spec §6.1 rule 1; the scan inside `dotnet publish` cannot see the bundle). */
export async function scanWranglerBundle(runtimeVersion = "11.0.0", log = console.log, dir = SAMPLE_DIR) {
  loadRepoEnv();
  const build = await runCommand(join(dir, "node_modules/.bin/cf"), ["build"], { cwd: dir, timeoutMs: 10 * MIN, env: process.env });
  must("cf build", build);
  const scan = must("cfw-scan on .cloudflare/output", await runCommand("node", [SCAN_TOOL, ".cloudflare/output", "--runtime", runtimeVersion], { cwd: dir, timeoutMs: 2 * MIN }));
  const summary = /cfw-scan: .*/.exec(scan)?.[0] ?? scan.trim();
  log(summary);
  return { summary, unreviewed: Number(/(\d+) finding\(s\)/.exec(scan)?.[1] ?? NaN) };
}

/** The template's npm `predeploy` script: verify-stamp over the Worker folder. */
export async function predeployStamp(log = console.log, dir = SAMPLE_DIR) {
  const out = must("npm run predeploy", await runCommand("npm", ["run", "predeploy", "--silent"], { cwd: dir, timeoutMs: 2 * MIN }));
  log(out.trim());
  return out.trim();
}

/** Parses the facts `cf deploy` prints. @param {string} out */
export function parseDeployOutput(out) {
  const num = (/** @type {RegExp} */ re) => {
    const v = re.exec(out)?.[1];
    return v === undefined ? null : Number(v);
  };
  return {
    versionId: /Current Version ID:\s*(\S+)/.exec(out)?.[1] ?? null,
    startupTimeMs: num(/Worker Startup Time:\s*(\d+)\s*ms/),
    uploadRawKiB: num(/Total Upload:\s*([\d.]+)\s*KiB/),
    uploadGzipKiB: num(/gzip:\s*([\d.]+)\s*KiB/),
  };
}

/**
 * `cf deploy` of the sample under the run's name on its custom domain. The env tells cloudflare.config.ts the name and host.
 * @param {import("./run.mjs").RunManifest} run
 * @param {string} message
 * @param {{ dir?: string, env?: Record<string, string>, args?: string[], allowTestHooks?: boolean }} [o] the sample, extra environment for cloudflare.config.ts, extra `cf deploy` arguments (for example `--secrets-file`)
 */
export async function cfDeploy(run, message, { dir = SAMPLE_DIR, env = {}, args = [], allowTestHooks = false } = {}) {
  // Only the cold-start experiments (eng/e2e/scenarios/perf.mjs, a throwaway cfw-e2e- Worker behind Access) deploy a test-hooks build, on purpose.
  if (!allowTestHooks || !OWNED_NAME.test(run.names.worker)) assertNotHooksBuild(join(dir, "bin/worker"));
  loadRepoEnv();
  const started = Date.now();
  const r = await runCommand(join(dir, "node_modules/.bin/cf"), ["deploy", "--message", message, ...args], {
    cwd: dir,
    timeoutMs: 10 * MIN,
    env: { ...process.env, CFW_WORKER_NAME: run.names.worker, CFW_WORKER_HOST: run.names.host, ...env },
  });
  const out = must("cf deploy", r);
  return { ...parseDeployOutput(out), deployWallMs: Date.now() - started, output: out };
}

/** `cf workers versions get latest --worker <name>`: the version-reported Startup Time (DEC-34). @param {string} worker */
export async function versionStartupTime(worker, dir = SAMPLE_DIR) {
  loadRepoEnv();
  const r = await runCommand(join(dir, "node_modules/.bin/cf"), ["workers", "versions", "get", "latest", "--worker", worker], { cwd: dir, timeoutMs: 3 * MIN, env: process.env });
  const out = must("cf workers versions get", r);
  const m = /"startup_time_ms"\s*:\s*(\d+)/.exec(out) ?? /startup[_ ]time[_ ]ms\D+(\d+)/i.exec(out);
  return { startupTimeMs: m ? Number(m[1]) : null, raw: m ? undefined : out.slice(-600) };
}

/** The startup gate (DEC-34, spec §5.2): warn 60 ms, fail 120 ms for JIT builds. @param {number | null} ms */
export function startupGate(ms, { warn = 60, fail = 120 } = {}) {
  if (ms === null || !Number.isFinite(ms)) return "unknown";
  return ms > fail ? "fail" : ms > warn ? "warn" : "pass";
}

/** Access first (DEC-63): reconcile the application and policy, then deploy. @param {import("./run.mjs").RunManifest} run @param {string} tokenId @param {string} message @param {(l: string) => void} [log] @param {Parameters<typeof cfDeploy>[2]} [deployOptions] */
export async function accessThenDeploy(run, tokenId, message, log = console.log, deployOptions = {}) {
  const { names } = run;
  run.record("access-policy", names.accessPolicies[0], "planned");
  run.record("access-app", names.accessApp, "planned");
  const access = await reconcileAccess("apply", run, tokenId);
  if (!access.ok) throw new Error(`cf-access-policy apply failed:\n${access.output.split("\n").slice(-15).join("\n")}`);
  run.record("access-policy", names.accessPolicies[0], "created");
  run.record("access-app", names.accessApp, "created");
  log(`access: application ${names.accessApp} and policy ${names.accessPolicies[0]} applied (before the Worker)`);
  run.record("worker", names.worker, "planned");
  run.record("custom-domain", names.host, "planned");
  const deploy = await cfDeploy(run, message, deployOptions);
  run.record("worker", names.worker, "created");
  run.record("custom-domain", names.host, "created");
  log(`deployed ${names.worker}: version ${deploy.versionId}, Worker Startup Time ${deploy.startupTimeMs} ms, upload ${deploy.uploadRawKiB} KiB (gzip ${deploy.uploadGzipKiB} KiB)`);
  return deploy;
}

/**
 * The smoke checks through Access: unauthenticated is stopped by OUR Access app (302 to the team's login, or 403); with the service token
 * /hello/Ada, /delay/50 and the fetch route answer as expected.
 * @param {string} host @param {{ clientId: string, clientSecret: string }} token
 */
export async function smoke(host, token, log = console.log) {
  const resolve = async () => resolveHost(host);
  const anon = await waitFor(async () => httpsRequest({ host, ip: await resolve(), path: "/hello/Ada", timeoutMs: 30000 }), (r) => r.status === 302 || r.status === 403, { tries: 40, delayMs: 5000 });
  log(`unauthenticated: HTTP ${anon.status ?? anon.error}${anon.location ? " -> " + anon.location.split("?")[0] : ""}`);
  const checks = [
    { path: "/hello/Ada", expect: (/** @type {string} */ b) => b === "Hello, Ada!" },
    { path: "/delay/50", expect: (/** @type {string} */ b) => b === "delayed 50 ms" },
    { path: `/fetch?url=${encodeURIComponent("https://cloudflare.com/cdn-cgi/trace")}`, expect: (/** @type {string} */ b) => b.startsWith("upstream 200: ") && /\bh=cloudflare\.com\b|fl=/.test(b) },
  ];
  const results = [];
  for (const c of checks) {
    const r = await waitFor(async () => httpsRequest({ host, ip: await resolve(), path: c.path, token, timeoutMs: 60000 }), (x) => x.status === 200, { tries: 24, delayMs: 5000 });
    const ok = r.status === 200 && c.expect(r.body);
    log(`service token ${c.path.split("?")[0]}: HTTP ${r.status} in ${Math.round(r.ms)} ms ${ok ? "ok" : "UNEXPECTED BODY"} ${String(r.body ?? "").slice(0, 60).replace(/\n/g, " ")}`);
    results.push({ path: c.path.split("?")[0], status: r.status, ms: Math.round(r.ms), ok });
  }
  return { anonymousStatus: anon.status, anonymousLocation: anon.location?.split("?")[0] ?? null, results, ok: (anon.status === 302 || anon.status === 403) && results.every((r) => r.ok) };
}
