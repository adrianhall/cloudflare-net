// The P4 deployed Workflow leg (spec §20.2 P4 exit, §14 ET-WF): create an instance of the Onboarding workflow, watch it through its retried step and its sleep, wait for
// the approval event, send it, and read the status and the step outputs until it is complete. Resources: Worker cfw-e2e-<runid>-wf with its Access app and policy (created
// before the deploy) and the Workflow it declares (cfw-e2e-<runid>-wf-onboarding-workflow). Teardown: Worker, Workflow (`cf workflows delete`, a Workflow outlives its Worker),
// Access; every name is verified gone, the workflow listing included.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { accessThenDeploy, predeployStamp, publishSample, scanWranglerBundle, versionStartupTime } from "../lib/deploy.mjs";
import { accountId, cfApiRaw } from "../lib/cloudflare.mjs";
import { ONBOARDING_DIR, RESULTS_DIR, RUNS_DIR, hostnameFor, loadRepoEnv } from "../lib/env.mjs";
import { httpsRequest, waitFor } from "../lib/http.mjs";
import { resolveHost } from "../lib/measure.mjs";
import { RunManifest, namesFor, newRunId } from "../lib/run.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";

/** @param {{ log?: (l: string) => void }} [o] */
export async function wfLeg({ log = console.log } = {}) {
  loadRepoEnv();
  const runId = newRunId();
  const run = RunManifest.create(runId, RUNS_DIR, namesFor(runId, hostnameFor, "wf"));
  const names = /** @type {Required<Pick<ReturnType<typeof namesFor>, "worker" | "host" | "workflow">>} */ (run.names);
  log(`== P4 deployed workflow leg, run ${runId}: worker ${names.worker} on ${names.host}, workflow ${names.workflow}`);
  /** @type {Record<string, any>} */
  const result = { runId, worker: names.worker, host: names.host, workflow: names.workflow, startedAt: new Date().toISOString(), steps: {} };
  /** @type {unknown} */
  let failure = null;
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  try {
    result.steps.publish = await publishSample(log, ONBOARDING_DIR);
    result.steps.bundleScan = await scanWranglerBundle("11.0.0", log, ONBOARDING_DIR);
    if (result.steps.bundleScan.unreviewed !== 0) throw new Error("the Wrangler bundle has unreviewed cfw-scan findings");
    result.steps.predeploy = await predeployStamp(log, ONBOARDING_DIR);
    const token = await requireServiceToken();

    run.record("workflow", names.workflow, "planned");
    const deploy = await accessThenDeploy(run, token.id, `e2e ${runId} wf`, log, { dir: ONBOARDING_DIR });
    run.record("workflow", names.workflow, "created");
    const reported = await versionStartupTime(names.worker, ONBOARDING_DIR);
    result.steps.deploy = { versionId: deploy.versionId, startupTimeMs: deploy.startupTimeMs, versionReportedStartupTimeMs: reported.startupTimeMs, uploadRawKiB: deploy.uploadRawKiB, uploadGzipKiB: deploy.uploadGzipKiB };

    const ip = async () => resolveHost(names.host);
    /** @param {string} path @param {string} [method] @param {unknown} [body] */
    const call = async (path, method = "GET", body) => httpsRequest({ host: names.host, ip: await ip(), path, method, body: body === undefined ? undefined : JSON.stringify(body), extraHeaders: body === undefined ? undefined : { "content-type": "application/json" }, token, timeoutMs: 90000 });
    const anon = await waitFor(async () => httpsRequest({ host: names.host, ip: await ip(), path: "/plain/5", timeoutMs: 30000 }), (r) => r.status === 302 || r.status === 403, { tries: 40, delayMs: 5000 });
    log(`unauthenticated: HTTP ${anon.status ?? anon.error}`);
    await waitFor(() => call("/plain/5"), (r) => r.status === 200, { tries: 24, delayMs: 5000 });

    // ---- ET-WF ----
    const id = `etwf-${Date.now().toString(36)}`;
    const created = await call(`/onboard?id=${id}`, "POST", { name: "Ada", failFirst: 1, sleepMs: 8000, approvalTimeoutMs: 600000 });
    if (created.status !== 201) throw new Error(`creating the instance failed: HTTP ${created.status} ${created.body.slice(0, 200)}`);
    log(`instance ${id} created`);
    const status = async () => JSON.parse((await call(`/onboard/${id}`)).body);
    /** The states seen, in order, while the run goes through its steps. @type {string[]} */
    const seen = [];
    const startedAt = Date.now();
    // The account step fails once and is retried, then the run sleeps 8 s and waits for the event.
    let waitingSince = 0;
    for (let i = 0; i < 120 && !waitingSince; i++) {
      const s = await status();
      if (seen.at(-1) !== s.state) seen.push(s.state);
      const steps = await instanceSteps(names.workflow, id);
      if (steps.some((x) => x.name.startsWith("await-approval"))) waitingSince = Date.now(); // the platform numbers its steps: await-approval-1
      else {
        if (i % 10 === 5) log(`  waiting for the approval step: status ${JSON.stringify(s).slice(0, 300)}; platform: ${JSON.stringify(await instanceRaw(names.workflow, id)).slice(0, 1200)}`);
        await sleep(2000);
      }
    }
    if (!waitingSince) throw new Error(`the run did not reach the approval wait: states ${seen.join(" → ")}`);
    log(`the run reached the approval wait after ${Math.round((waitingSince - startedAt) / 1000)} s (states ${seen.join(" → ")})`);
    // While the run waits, other requests are answered at once (the run holds no lock).
    const plainStarted = Date.now();
    const plain = await call("/plain/20");
    const plainMs = Date.now() - plainStarted;
    log(`a plain request while the run waits: HTTP ${plain.status} in ${plainMs} ms`);
    if (plain.status !== 200) throw new Error("a plain request failed while the run waits");
    const approved = await call(`/onboard/${id}/approve?approved=true&by=grace`, "POST");
    if (approved.status !== 202) throw new Error(`sending the event failed: HTTP ${approved.status}`);
    const done = await waitFor(status, (s) => s.state === "Complete" || s.state === "Errored", { tries: 90, delayMs: 3000 });
    seen.push(done.state);
    const detail = await instanceDetail(names.workflow, id);
    const out = done.output ?? {};
    const checks = {
      complete: done.state === "Complete",
      accountId: out.accountId === `acct-${id}`,
      approvedBy: out.approvedBy === "grace",
      retried: out.attempts === 2,
      notified: Array.isArray(out.notified) && out.notified.length === 2,
      stepOutputs: ["create-account", "cool-off", "await-approval", "welcome-email", "provision"].every((n) => detail.steps.some((s) => s.name.startsWith(n))),
    };
    log(`ET-WF: ${JSON.stringify({ state: done.state, output: out })}`);
    log(`ET-WF: step records from the platform: ${detail.steps.map((s) => `${s.name}(${s.type})`).join(", ")}; the run function ran ${out.runs} time(s) in the isolate that finished it`);
    result.steps.etwf = { instance: id, states: seen, timeToWaitSeconds: Math.round((waitingSince - startedAt) / 1000), plainWhileWaitingMs: plainMs, status: done, platformStatus: detail.status, steps: detail.steps, checks };
    if (!Object.values(checks).every(Boolean)) throw new Error(`ET-WF checks failed: ${JSON.stringify(checks)}`);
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
    result.teardown = { ok: teardown.ok, verify: teardown.lines };
    result.finishedAt = new Date().toISOString();
    mkdirSync(RESULTS_DIR, { recursive: true });
    const file = join(RESULTS_DIR, `p4-wf-${runId}.json`);
    writeFileSync(file, sanitize(JSON.stringify(result, null, 2)) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !failure && teardown.ok, result };
}

/** The platform's record of an instance (status, step records): `GET /accounts/<id>/workflows/<name>/instances/<id>`. @param {string} workflow @param {string} id */
async function instanceDetail(workflow, id) {
  const r = await cfApiRaw("GET", `/accounts/${accountId()}/workflows/${workflow}/instances/${id}`);
  const steps = (r.result?.steps ?? []).map((/** @type {any} */ s) => ({ name: s.name, type: s.type, success: s.success ?? null, output: s.output === undefined ? undefined : s.output, attempts: Array.isArray(s.attempts) ? s.attempts.length : undefined }));
  return { status: r.result?.status ?? null, steps };
}

/** The platform's raw answer, for diagnosing a run that does not move. @param {string} workflow @param {string} id */
async function instanceRaw(workflow, id) {
  try {
    return (await cfApiRaw("GET", `/accounts/${accountId()}/workflows/${workflow}/instances/${id}`)).result;
  } catch (e) {
    return { error: String(e) };
  }
}

/** @param {string} workflow @param {string} id */
async function instanceSteps(workflow, id) {
  try {
    return (await instanceDetail(workflow, id)).steps;
  } catch {
    return [];
  }
}
