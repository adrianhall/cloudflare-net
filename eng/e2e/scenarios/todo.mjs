// The deployed Todo leg: the model sample (samples/Todo) deployed the way a user deploys it. Resources: Worker cfw-e2e-<runid>-todo on its custom domain
// (workersDev false), its Access application and policy (created BEFORE the deploy, with the shared service token), and D1 cfw-e2e-<runid>-db.
//   1. `cf d1 create`, then the remote migrations (applied twice: the second apply is a no-op)
//   2. Access, then the sample's own `npm run deploy` (so its `predeploy` runs: build, bundle, Wrangler-bundle scan, build-stamp check)
//   3. smoke through Access: anonymous is stopped; with the service token CRUD, validation (400 problem+json), 404 problem+json and paging
//   4. `cf observability tail` (hard timeout) captures one structured log line
// Teardown in `finally`, in this order: Worker, Access, D1; verified by exact name. Evidence: eng/e2e/results/todo-<runid>.json.
//
// `e2e todo --readme` runs the deploy path **exactly as samples/Todo/README.md writes it**: the fenced blocks under "## Deploy" and "## Tear down" run in a clean shell (empty environment
// except PATH, HOME, USER, TMPDIR, LANG and CLOUDFLARE_*), after the harness created the Access application and policy. The only edit is what a reader does: their three names replace the README's
// placeholders (todo-worker, todo-db, todo.example.com). The README's tear down deletes the Worker, then the database; the harness then removes Access and verifies by exact name
// (Access goes after the database here, because the README is run as written; the D1 database is not behind Access).
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand, startProcess } from "../../lib/proc.mjs";
import { dotnetEnv } from "../../../tests/Templates.Tests/lib/templates.mjs";
import { parseDeployOutput, versionStartupTime } from "../lib/deploy.mjs";
import { reconcileAccess } from "../lib/access.mjs";
import { accountId, cfApiRaw } from "../lib/cloudflare.mjs";
import { E2E_PREFIX, REPO_ROOT, RESULTS_DIR, RUNS_DIR, hostnameFor, loadRepoEnv } from "../lib/env.mjs";
import { httpsRequest, waitFor } from "../lib/http.mjs";
import { resolveHost } from "../lib/measure.mjs";
import { RunManifest, newRunId, workerNameFor } from "../lib/run.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";

const MIN = 60 * 1000;
const TODO_DIR = join(REPO_ROOT, "samples/Todo/src/Todo.Worker");
const cf = join(TODO_DIR, "node_modules/.bin/cf");

/** @param {string} label @param {{ code: number | null, output: string, timedOut: boolean }} r */
function must(label, r) {
  if (r.code !== 0 || r.timedOut) throw new Error(`${label} failed (exit ${r.code}${r.timedOut ? ", timed out" : ""}):\n${r.output.split("\n").slice(-12).join("\n")}`);
  return r.output;
}

/** The first ```bash block under a README heading. @param {string} readme @param {string} heading */
export function readmeBlock(readme, heading) {
  const at = readme.indexOf(`\n${heading}\n`);
  if (at < 0) throw new Error(`README has no heading ${heading}`);
  const m = /```bash\n([\s\S]*?)```/.exec(readme.slice(at + heading.length));
  if (!m) throw new Error(`README has no bash block under ${heading}`);
  return m[1];
}

/**
 * Runs a script in a clean shell: an empty environment except PATH, HOME, USER, TMPDIR, LANG and CLOUDFLARE_* (credentials). Hard timeout; the process group is killed by PID.
 * @param {string} script @param {string} cwd @param {number} timeoutMs @param {Record<string, string>} [extra]
 * @returns {Promise<{ code: number | null, timedOut: boolean, output: string }>}
 */
function runCleanShell(script, cwd, timeoutMs, extra = {}) {
  /** @type {Record<string, string>} */
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", USER: process.env.USER ?? "", TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: "C.UTF-8", TERM: "dumb", ...extra }; // what any login shell has; TMPDIR matters (NuGet locks live there)
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith("CLOUDFLARE_") && v !== undefined) env[k] = v;
  return new Promise((resolve) => {
    const child = spawn("sh", ["-e", "-c", script], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-/** @type {number} */ (child.pid), "SIGKILL");
      } catch {
        /* gone */
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, output });
    });
  });
}

/** The names of a Todo run: Worker `cfw-e2e-<runid>-todo`, Access app and policy named after it, D1 `cfw-e2e-<runid>-db`. @param {string} runId */
export function todoNames(runId) {
  const worker = workerNameFor(runId, "todo");
  return { runId, worker, host: hostnameFor(worker), accessApp: worker, accessPolicies: [`${worker}-service`], d1: `${E2E_PREFIX}${runId}-db` };
}

/** @param {{ log?: (l: string) => void }} [o] */
/** @param {{ log?: (l: string) => void, readme?: boolean, afterChecks?: (ctx: { names: any, token: { id: string, clientId: string, clientSecret: string }, call: (path: string, method?: string, body?: unknown) => Promise<any>, log: (l: string) => void }) => Promise<unknown> }} [o] `afterChecks`: the deployed memory scenario (CRUD load) runs after the smoke checks, before teardown */
export async function todoLeg({ log = console.log, readme = false, afterChecks } = {}) {
  loadRepoEnv();
  const runId = newRunId();
  const run = RunManifest.create(runId, RUNS_DIR, todoNames(runId));
  const names = /** @type {Required<ReturnType<typeof todoNames>>} */ (run.names);
  log(`== Todo deployed leg, run ${runId}: worker ${names.worker} on ${names.host}, d1 ${names.d1}`);
  /** @type {Record<string, any>} */
  const result = { runId, worker: names.worker, host: names.host, d1: names.d1, startedAt: new Date().toISOString(), steps: {} };
  result.mode = readme ? "readme" : "harness";
  /** @type {(() => Promise<{ code: number | null, timedOut: boolean, output: string }>) | undefined} */
  let readmeTeardown;
  /** @type {unknown} */
  let failure = null;
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  try {
    const token = await requireServiceToken();

    if (!readme) {
      // ---- D1 and remote migrations ----
      run.record("d1", names.d1, "planned");
      const created = must("cf d1 create", await runCommand(cf, ["d1", "create", "--name", names.d1], { cwd: TODO_DIR, timeoutMs: 3 * MIN, env: process.env }));
      run.record("d1", names.d1, "created");
      const databaseId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(created)?.[0];
      if (!databaseId) throw new Error(`cf d1 create did not print a database id:\n${created.slice(-600)}`);
      log(`d1 ${names.d1} created`);
      const apply = () => runCommand(cf, ["d1", "migrations", "apply", databaseId, "--dir", "Migrations"], { cwd: TODO_DIR, timeoutMs: 5 * MIN, env: process.env });
      const first = must("cf d1 migrations apply (first)", await apply());
      const second = must("cf d1 migrations apply (second)", await apply());
      const appliedFirst = /0001_init\.sql/.test(first) && /✅|applied|success/i.test(first);
      const secondQuiet = !/0001_init\.sql[\s\S]*✅/.test(second);
      result.steps.migrate = { appliedFirst, idempotent: secondQuiet, firstOutput: sanitize(first.trim().split("\n").slice(-6).join("\n")) };
      log(`migrations: first apply ${appliedFirst ? "applied 0001_init.sql" : "UNEXPECTED"}; re-apply ${secondQuiet ? "applied nothing" : "UNEXPECTED"}`);
      if (!appliedFirst || !secondQuiet) throw new Error("the migration did not apply once and only once");

      // ---- Access first, then the sample's own npm run deploy ----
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
      const deploy = await runCommand("npm", ["run", "deploy"], {
        cwd: TODO_DIR,
        timeoutMs: 25 * MIN,
        env: { ...process.env, ...dotnetEnv, CloudflareTestHooks: "", CFW_WORKER_NAME: names.worker, CFW_WORKER_HOST: names.host, CFW_D1_ID: databaseId, CFW_D1_NAME: names.d1 },
      });
      run.record("worker", names.worker, "created");
      run.record("custom-domain", names.host, "created");
      if (deploy.code !== 0 || deploy.timedOut) throw new Error(`npm run deploy failed (exit ${deploy.code}):\n${deploy.output.split("\n").slice(-25).join("\n")}`);
      const facts = parseDeployOutput(deploy.output);
      const stampLines = deploy.output.match(/^stamp ok: [0-9a-f]{16}$/gm) ?? [];
      const cleanScan = /^cfw-scan: runtime \S+: .*, 0 finding\(s\),/m.test(deploy.output);
      if (stampLines.length < 2 || !cleanScan) throw new Error(`the sample's predeploy and deploy guards did not both run (stamp lines ${stampLines.length}, clean scan ${cleanScan})`);
      const reported = await versionStartupTime(names.worker, TODO_DIR);
      result.steps.deploy = { ...facts, deployWallMs: Date.now() - started, versionReportedStartupTimeMs: reported.startupTimeMs, stampLines: stampLines.length, cleanScan };
      log(`deployed ${names.worker}: version ${facts.versionId}, startup ${facts.startupTimeMs} ms, upload ${facts.uploadRawKiB} KiB (gzip ${facts.uploadGzipKiB} KiB)`);
    } else {
      // ---- the README's own commands ----
      const text = readFileSync(join(REPO_ROOT, "samples/Todo/README.md"), "utf8");
      const substitute = (/** @type {string} */ s) => s.replaceAll("todo-worker", names.worker).replaceAll("todo-db", names.d1).replaceAll("todo.example.com", names.host);
      run.record("d1", names.d1, "planned");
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
      const script = substitute(readmeBlock(text, "## Deploy")) + '\necho "d1-id=$CFW_D1_ID"\n';
      const deploy = await runCleanShell(script, REPO_ROOT, 30 * MIN);
      run.record("d1", names.d1, "created");
      run.record("worker", names.worker, "created");
      run.record("custom-domain", names.host, "created");
      if (deploy.code !== 0 || deploy.timedOut) throw new Error(`the README's deploy block failed (exit ${deploy.code}):\n${deploy.output.split("\n").slice(-25).join("\n")}`);
      const databaseId = /^d1-id=(\S+)$/m.exec(deploy.output)?.[1] ?? "";
      const facts = parseDeployOutput(deploy.output);
      const stampLines = deploy.output.match(/^stamp ok: [0-9a-f]{16}$/gm) ?? [];
      const cleanScan = /^cfw-scan: runtime \S+: .*, 0 finding\(s\),/m.test(deploy.output);
      if (stampLines.length < 2 || !cleanScan) throw new Error(`the guards did not both run (stamp lines ${stampLines.length}, clean scan ${cleanScan})`);
      result.steps.deploy = { ...facts, deployWallMs: Date.now() - started, stampLines: stampLines.length, cleanScan, viaReadme: true };
      log(`README deploy block ran in a clean shell: version ${facts.versionId}, startup ${facts.startupTimeMs} ms, upload ${facts.uploadRawKiB} KiB (gzip ${facts.uploadGzipKiB} KiB), ${stampLines.length} stamp lines`);
      readmeTeardown = () => runCleanShell(substitute(readmeBlock(text, "## Tear down")), REPO_ROOT, 10 * MIN, { CFW_D1_ID: databaseId });
    }

    // ---- smoke through Access ----
    const ip = async () => resolveHost(names.host);
    const anon = await waitFor(async () => httpsRequest({ host: names.host, ip: await ip(), path: "/todos", timeoutMs: 30000 }), (r) => r.status === 302 || r.status === 403, { tries: 40, delayMs: 5000 });
    log(`unauthenticated: HTTP ${anon.status ?? anon.error}`);
    /** @param {string} path @param {string} [method] @param {unknown} [body] */
    const call = async (path, method = "GET", body) => {
      // A request that cannot even resolve or connect (the name of a new custom domain is not everywhere yet, ENOTFOUND) is retried, a few seconds apart; an answer of any status is not.
      /** @type {Awaited<ReturnType<typeof httpsRequest>> | undefined} */
      let r;
      for (let attempt = 1; !r; attempt++) {
        try {
          r = await httpsRequest({ host: names.host, ip: await ip(), path, method, body: body === undefined ? undefined : JSON.stringify(body), token, timeoutMs: 60000 });
        } catch (e) {
          if (attempt >= 6 || !/ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT/.test(String(e))) throw e;
          log(`  note: ${method} ${path}: ${String(e).slice(0, 100)}; retry ${attempt}`);
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
      }
      // An answer the smoke does not expect from the Worker (a 5xx, or a 403 from Access): keep what identifies it (diagnosis of an intermittent platform answer).
      if (r.status >= 500 || r.status === 403) log(`  note: ${method} ${path} answered ${r.status} (server ${r.headers.server ?? "?"}, x-cfw-reason ${r.headers["x-cfw-reason"] ?? "-"}, cf-ray ${String(r.headers["cf-ray"] ?? "?").slice(0, 24)}, body ${String(r.body).replace(/\s+/g, " ").slice(0, 200)})`);
      return r;
    };
    const ready = await waitFor(() => call("/todos"), (r) => r.status === 200, { tries: 24, delayMs: 5000 });
    /** @type {{ name: string, ok: boolean, detail: string }[]} */
    const checks = [];
    const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail) => {
      checks.push({ name, ok, detail });
      log(`  ${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
    };
    check("list of an empty database", ready.status === 200 && ready.body === '{"items":[]}', `${ready.status} ${ready.body.slice(0, 40)}`);
    const made = await call("/todos", "POST", { title: "Buy milk", notes: "2 litres", dueDate: "2026-12-01" });
    const id = made.status === 201 ? JSON.parse(made.body).id : -1;
    check("create", made.status === 201 && id === 1 && made.headers.location === "/todos/1", `${made.status} location ${made.headers.location}`);
    const got = await call(`/todos/${id}`);
    check("get", got.status === 200 && JSON.parse(got.body).title === "Buy milk", `${got.status}`);
    const put = await call(`/todos/${id}`, "PUT", { title: "Buy oat milk" });
    check("put", put.status === 200 && JSON.parse(put.body).title === "Buy oat milk" && JSON.parse(put.body).notes === undefined, `${put.status}`);
    const done = await call(`/todos/${id}/complete`, "PATCH");
    check("complete", done.status === 200 && JSON.parse(done.body).completed === true, `${done.status}`);
    const bad = await call("/todos", "POST", { title: "", dueDate: "soon" });
    check("validation is 400 problem+json with field errors", bad.status === 400 && String(bad.headers["content-type"]).startsWith("application/problem+json") && Object.keys(JSON.parse(bad.body).errors).sort().join() === "dueDate,title", `${bad.status} ${bad.body.slice(0, 80)}`);
    for (let i = 2; i <= 4; i++) await call("/todos", "POST", { title: `todo ${i}` });
    const page1 = JSON.parse((await call("/todos?limit=2")).body);
    const page2 = JSON.parse((await call(`/todos?limit=2&cursor=${page1.nextCursor}`)).body);
    check("paging", page1.items.map((/** @type {any} */ t) => t.id).join() === "4,3" && page2.items.map((/** @type {any} */ t) => t.id).join() === "2,1" && page2.nextCursor === undefined, `${page1.items.length}+${page2.items.length} items`);
    const filtered = JSON.parse((await call("/todos?completed=true")).body);
    check("completed filter", filtered.items.length === 1 && filtered.items[0].id === 1, `${filtered.items.length} item(s)`);
    const del = await call(`/todos/${id}`, "DELETE");
    const missing = await call(`/todos/${id}`);
    check("delete then 404 problem+json", del.status === 204 && missing.status === 404 && String(missing.headers["content-type"]).startsWith("application/problem+json"), `${del.status}, ${missing.status}${del.status === 204 ? "" : ` (delete answered: server ${del.headers.server ?? "?"}, content-type ${del.headers["content-type"] ?? "?"}, cf-ray ${String(del.headers["cf-ray"] ?? "?").slice(0, 24)}, body ${String(del.body).replace(/\s+/g, " ").slice(0, 160)})`}`);
    result.steps.smoke = { anonymousStatus: anon.status, ok: checks.every((c) => c.ok) && (anon.status === 302 || anon.status === 403), checks };
    if (!result.steps.smoke.ok) throw new Error("smoke checks failed");

    // ---- tail: one structured log line (hard timeout, killed by PID) ----
    const tail = startProcess(cf, ["observability", "tail", "--worker", names.worker], { cwd: TODO_DIR, env: process.env });
    let line = "";
    try {
      await new Promise((r) => setTimeout(r, 8000)); // let the live tail attach before the request
      const deadline = Date.now() + 2 * MIN;
      while (!line && Date.now() < deadline) {
        await call("/todos", "POST", { title: "tail me" });
        for (let i = 0; i < 10 && !line; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          line = tail.output.split("\n").find((l) => /create todo \d+: created in/.test(l)) ?? "";
        }
      }
    } finally {
      tail.stop();
    }
    if (!line) throw new Error(`no structured log line within the timeout\n${tail.output.slice(-600)}`);
    const hasFields = ["Operation", "TodoId", "Outcome", "DurationMs"].every((f) => line.includes(f));
    const leaksTitle = tail.output.includes("tail me") || tail.output.includes("Buy milk");
    result.steps.tail = { ok: hasFields && !leaksTitle, structuredFields: hasFields, todoTextInLogs: leaksTitle, excerpt: sanitize(line.slice(0, 600)) };
    log(`tail: captured one event (${line.length} bytes), structured fields ${hasFields}, todo text in logs ${leaksTitle}`);
    if (!hasFields || leaksTitle) throw new Error("the tailed log line lacks the structured fields, or a title leaked into the logs");
    if (afterChecks) result.steps.memoryLoad = await afterChecks({ names, token, call, log });
  } catch (e) {
    failure = e;
    result.failure = sanitize(String(/** @type {any} */ (e)?.stack ?? e).split("\n").slice(0, 8).join("\n"));
    log(`!!! leg failed: ${String(e)}`);
    result.workerLogs = await workerErrorLogs(names.worker, Date.parse(result.startedAt) - 60000, log);
  } finally {
    if (readmeTeardown) {
      const r = await readmeTeardown();
      log(`README tear down block: exit ${r.code}${r.timedOut ? " (timed out)" : ""}`);
      result.steps.readmeTeardown = { exitCode: r.code, output: sanitize(r.output.trim().split("\n").slice(-6).join("\n")) };
    }
    try {
      teardown = await teardownRun(run, { log });
    } catch (e) {
      log(`!!! teardown threw: ${String(e)}`);
      teardown = { ok: false, lines: [String(e)] };
    }
    result.teardown = { ok: teardown.ok, verify: teardown.lines };
    result.finishedAt = new Date().toISOString();
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `todo-${readme ? "readme-" : ""}${runId}.json`);
    writeFileSync(file, sanitize(JSON.stringify(result, null, 2)) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !failure && teardown.ok, result };
}

/**
 * Diagnosis of a failed leg: the error-level log lines and the failing invocations of the Worker from Workers Logs (they appear 10-40 s late: polled once after 45 s). Never throws.
 * @param {string} worker @param {number} from @param {(l: string) => void} log
 */
async function workerErrorLogs(worker, from, log) {
  try {
    await new Promise((r) => setTimeout(r, 45000));
    const body = { queryId: `e2e-${worker}`, view: "events", limit: 100, timeframe: { from, to: Date.now() + 60000 }, parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: worker }], filterCombination: "and" } };
    const r = await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body });
    const events = /** @type {any[]} */ (r.result?.events?.events ?? []);
    const interesting = events.filter((e) => /"level":"error"|"outcome":"(?!ok)|exception|Error/.test(JSON.stringify(e)));
    log(`worker logs: ${events.length} event(s), ${interesting.length} with an error`);
    const lines = interesting.slice(0, 12).map((e) => sanitize(JSON.stringify({ at: e.timestamp, outcome: e.$workers?.outcome, status: e.$workers?.event?.response?.status, source: e.source })).slice(0, 600));
    for (const l of lines) log(`  ${l}`);
    return lines;
  } catch (e) {
    log(`worker logs: not available (${String(e).slice(0, 120)})`);
    return [];
  }
}
