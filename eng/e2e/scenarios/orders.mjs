// The P2 deployed Orders leg (spec §20.2): ET-MIGRATE (a per-run D1 database, remote migrations, idempotent re-apply), ET-SECRETS (a throwaway
// secret uploaded with --secrets-file, read by the Worker, absent from logs, config and fragment) and ET-TAIL (`cf observability tail` captures a
// JSON log line). Resources: Worker cfw-e2e-<runid>-orders with its Access app and policy (created before the deploy) and D1 cfw-e2e-<runid>-db.
// Teardown order: Worker, Access, D1; everything is verified gone by exact name.
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand, startProcess } from "../../lib/proc.mjs";
import { accessThenDeploy, predeployStamp, publishSample, scanWranglerBundle, versionStartupTime } from "../lib/deploy.mjs";
import { ORDERS_DIR, RESULTS_DIR, RUNS_DIR, hostnameFor, loadRepoEnv } from "../lib/env.mjs";
import { httpsRequest, waitFor } from "../lib/http.mjs";
import { findLeaks } from "../lib/leaks.mjs";
import { resolveHost } from "../lib/measure.mjs";
import { RunManifest, namesFor, newRunId } from "../lib/run.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";

const MIN = 60 * 1000;
const cf = join(ORDERS_DIR, "node_modules/.bin/cf");

/** @param {string} label @param {{ code: number | null, output: string, timedOut: boolean }} r */
function must(label, r) {
  if (r.code !== 0 || r.timedOut) throw new Error(`${label} failed (exit ${r.code}${r.timedOut ? ", timed out" : ""}):\n${r.output.split("\n").slice(-12).join("\n")}`);
  return r.output;
}

/** The Worker's checksum of a secret: the sum of its UTF-16 code units (the route returns it with the length; the value never leaves the Worker). @param {string} text */
export const checksumOf = (text) => [...text].reduce((sum, c) => sum + c.charCodeAt(0), 0);

/** @param {{ log?: (l: string) => void }} [o] */
export async function ordersLeg({ log = console.log } = {}) {
  loadRepoEnv();
  const runId = newRunId();
  const run = RunManifest.create(runId, RUNS_DIR, namesFor(runId, hostnameFor, "orders"));
  const names = /** @type {Required<ReturnType<typeof namesFor>>} */ (run.names);
  log(`== P2 deployed orders leg, run ${runId}: worker ${names.worker} on ${names.host}, d1 ${names.d1}`);
  /** @type {Record<string, any>} */
  const result = { runId, worker: names.worker, host: names.host, d1: names.d1, startedAt: new Date().toISOString(), steps: {} };
  const secret = `cfw-throwaway-${randomBytes(18).toString("hex")}`;
  const secretsFile = join(run.dir, "secrets.json");
  /** @type {unknown} */
  let failure = null;
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  try {
    result.steps.publish = await publishSample(log, ORDERS_DIR);
    result.steps.bundleScan = await scanWranglerBundle("11.0.0", log, ORDERS_DIR);
    if (result.steps.bundleScan.unreviewed !== 0) throw new Error("the Wrangler bundle has unreviewed cfw-scan findings");
    result.steps.predeploy = await predeployStamp(log, ORDERS_DIR);
    const token = await requireServiceToken();

    // ---- ET-MIGRATE ----
    run.record("d1", names.d1, "planned");
    const created = must("cf d1 create", await runCommand(cf, ["d1", "create", "--name", names.d1], { cwd: ORDERS_DIR, timeoutMs: 3 * MIN, env: process.env }));
    run.record("d1", names.d1, "created");
    const databaseId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(created)?.[0];
    if (!databaseId) throw new Error(`cf d1 create did not print a database id:\n${created.slice(-600)}`);
    log(`d1 ${names.d1} created (id ${databaseId.slice(0, 8)}…)`);
    const apply = () => runCommand(cf, ["d1", "migrations", "apply", databaseId, "--dir", "Migrations"], { cwd: ORDERS_DIR, timeoutMs: 5 * MIN, env: process.env });
    const first = must("cf d1 migrations apply (first)", await apply());
    const second = must("cf d1 migrations apply (second, idempotent)", await apply());
    const appliedFirst = /0001_init\.sql/.test(first) && /✅|applied|success/i.test(first);
    const secondQuiet = !/0001_init\.sql[\s\S]*✅/.test(second);
    log(`migrations: first apply ${appliedFirst ? "applied 0001_init.sql" : "UNEXPECTED"}; re-apply ${secondQuiet ? "applied nothing" : "UNEXPECTED"}`);
    result.steps.migrate = { databaseId: "<id>", firstOutput: sanitize(first.trim().split("\n").slice(-8).join("\n")), secondOutput: sanitize(second.trim().split("\n").slice(-8).join("\n")), appliedFirst, idempotent: secondQuiet };
    if (!appliedFirst || !secondQuiet) throw new Error("ET-MIGRATE: the first apply did not apply 0001_init.sql or the re-apply was not a no-op");

    // ---- deploy (Access first, then the Worker with its secret) ----
    mkdirSync(run.dir, { recursive: true });
    writeFileSync(secretsFile, JSON.stringify({ API_TOKEN: secret }), { mode: 0o600 });
    const deploy = await accessThenDeploy(run, token.id, `e2e ${runId} orders`, log, { dir: ORDERS_DIR, env: { CFW_D1_ID: databaseId, CFW_D1_NAME: names.d1 }, args: ["--secrets-file", secretsFile] });
    rmSync(secretsFile, { force: true }); // the secret now lives only in this process and in the Worker
    const versionReported = await versionStartupTime(names.worker, ORDERS_DIR);
    result.steps.deploy = { versionId: deploy.versionId, startupTimeMs: deploy.startupTimeMs, versionReportedStartupTimeMs: versionReported.startupTimeMs, uploadRawKiB: deploy.uploadRawKiB, uploadGzipKiB: deploy.uploadGzipKiB };

    // ---- smoke through Access ----
    const ip = async () => resolveHost(names.host);
    const anon = await waitFor(async () => httpsRequest({ host: names.host, ip: await ip(), path: "/orders/count", timeoutMs: 30000 }), (r) => r.status === 302 || r.status === 403, { tries: 40, delayMs: 5000 });
    log(`unauthenticated: HTTP ${anon.status ?? anon.error}`);
    /** @param {string} path @param {string} [method] @param {string} [body] */
    const call = async (path, method = "GET", body) => httpsRequest({ host: names.host, ip: await ip(), path, method, body, token, timeoutMs: 60000 });
    const ready = await waitFor(() => call("/orders/count"), (r) => r.status === 200, { tries: 24, delayMs: 5000 });
    /** @type {{ name: string, ok: boolean, detail: string }[]} */
    const checks = [];
    const check = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail) => {
      checks.push({ name, ok, detail });
      log(`  ${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
    };
    check("count of an empty database", ready.status === 200 && ready.body === "0", `${ready.status} ${ready.body.slice(0, 40)}`);
    const created1 = await call("/orders", "POST", JSON.stringify({ customer: "Ada", amountCents: 1250, note: "first" }));
    check("create an order", created1.status === 201 && JSON.parse(created1.body).id === 1, `${created1.status} ${created1.body.slice(0, 60)}`);
    const got = await call("/orders/1");
    check("get the order", got.status === 200 && JSON.parse(got.body).customer === "Ada" && JSON.parse(got.body).amountCents === 1250, `${got.status}`);
    const bulk = await call("/orders/bulk", "POST", JSON.stringify([{ customer: "x", amountCents: 1, note: null }, { customer: "y", amountCents: -5, note: null }]));
    const afterBulk = await call("/orders/count");
    check("an atomic batch that fails rolls back", bulk.status === 409 && afterBulk.body === "1", `${bulk.status}, count ${afterBulk.body}`);
    const int64 = await call("/diagnostics/int64");
    check("int64 beyond 2^53 is refused and readable as text", int64.status === 422 && int64.body.endsWith("9007199254740993"), `${int64.status}`);
    result.steps.smoke = { ok: checks.every((c) => c.ok), checks };
    if (!result.steps.smoke.ok) throw new Error("smoke checks failed");

    // ---- ET-SECRETS ----
    const read = await call("/diagnostics/secret");
    const parsed = read.status === 200 ? JSON.parse(read.body) : {};
    const secretOk = parsed.length === secret.length && parsed.checksum === checksumOf(secret);
    log(`ET-SECRETS: the Worker read the secret (length ${parsed.length}, checksum match: ${secretOk})`);
    if (!secretOk) throw new Error(`ET-SECRETS: the Worker did not read the uploaded secret (HTTP ${read.status})`);

    // ---- ET-TAIL ----
    const tail = startProcess(cf, ["observability", "tail", "--worker", names.worker], { cwd: ORDERS_DIR, env: process.env });
    let tailLine = "";
    try {
      await new Promise((r) => setTimeout(r, 8000)); // let the live tail attach before the request
      const deadline = Date.now() + 2 * MIN;
      while ((!tailLine || !/Reading the API token \[redacted\]/.test(tail.output)) && Date.now() < deadline) {
        const hit = await call("/orders", "POST", JSON.stringify({ customer: "Tail", amountCents: 5, note: null }));
        if (hit.status !== 201) throw new Error(`ET-TAIL: the request that should log failed with HTTP ${hit.status}`);
        await call("/diagnostics/secret"); // logs the secret through the logger: the tailed line must show the redacted marker
        for (let i = 0; i < 10 && (!tailLine || !/Reading the API token \[redacted\]/.test(tail.output)); i++) {
          await new Promise((r) => setTimeout(r, 1500));
          tailLine = tail.output.split("\n").find((l) => /Created order \d+ for Tail/.test(l)) ?? "";
        }
      }
    } finally {
      tail.stop();
    }
    if (!tailLine) throw new Error(`ET-TAIL: no JSON log line within the timeout\n${tail.output.slice(-600)}`);
    let tailEvent = null;
    try {
      tailEvent = JSON.parse(tailLine);
    } catch {
      /* the line is not pure JSON: the next check will say so */
    }
    const logObject = /\{\\?"level\\?":.*?"msg\\?":\\?"Created order \d+ for Tail[^}]*\}[^}]*\}/.exec(tailLine)?.[0];
    const tailOk = tailEvent !== null && /Created order \d+ for Tail/.test(tailLine) && /category|Orders\.OrderService/.test(tailLine);
    result.steps.tail = { ok: tailOk, eventIsJson: tailEvent !== null, loggedFields: ["level", "msg", "category", "invocation", "handler"].filter((f) => tailLine.includes(f)), excerpt: sanitize(tailLine.slice(0, 500)), logObjectFound: Boolean(logObject) };
    log(`ET-TAIL: captured one event (${tailLine.length} bytes), fields ${result.steps.tail.loggedFields.join(",")}`);
    if (!tailOk) throw new Error("ET-TAIL: the captured line is not a JSON event carrying the structured log entry");

    // ---- ET-SECRETS: where the value must not be ----
    const allTail = tail.output;
    const leaks = findLeaks(secret, {
      paths: [join(ORDERS_DIR, "cloudflare.dotnet.ts"), join(ORDERS_DIR, "cloudflare.config.ts"), join(ORDERS_DIR, ".cloudflare/output"), join(ORDERS_DIR, "bin/worker.reports"), join(ORDERS_DIR, "bin/worker"), run.dir],
      texts: { "cf deploy output": deploy.output, "cf observability tail output": allTail },
    });
    const redactedSeen = /Reading the API token \[redacted\]/.test(allTail);
    result.steps.secrets = { workerReadIt: secretOk, checkedTargets: leaks.checked, foundIn: leaks.found, redactedInTailedLogs: redactedSeen };
    log(`ET-SECRETS: ${leaks.checked} target(s) checked (fragment, config, Wrangler output, Worker folder, reports, run folder, deploy output, tail output): ${leaks.found.length ? "FOUND IN " + leaks.found.join(", ") : "value absent"}; redacted marker in the tailed logs: ${redactedSeen}`);
    if (leaks.found.length) throw new Error(`ET-SECRETS: the secret value was found in ${leaks.found.join(", ")}`);
    if (!redactedSeen) throw new Error("ET-SECRETS: the log of the secret route does not show the redacted marker");
  } catch (e) {
    failure = e;
    result.failure = sanitize(String(/** @type {any} */ (e)?.stack ?? e).split("\n").slice(0, 8).join("\n"));
    log(`!!! leg failed: ${String(e).replaceAll(secret, "<secret>")}`);
  } finally {
    rmSync(secretsFile, { force: true });
    try {
      teardown = await teardownRun(run, { log });
    } catch (e) {
      log(`!!! teardown threw: ${String(e)}`);
      teardown = { ok: false, lines: [String(e)] };
    }
    result.teardown = { ok: teardown.ok, verify: teardown.lines };
    result.finishedAt = new Date().toISOString();
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `p2-orders-${runId}.json`);
    const text = JSON.stringify(result, null, 2);
    if (text.includes(secret)) throw new Error("refusing to write a results file that contains the secret");
    writeFileSync(file, sanitize(text) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !failure && teardown.ok, result };
}
