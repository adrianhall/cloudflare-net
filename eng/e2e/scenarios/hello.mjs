// The P1 deployed hello leg (spec §20.2): publish, bundle scan, stamp check, Access-first deploy, smoke, startup gate, PT-COLD, deployed
// burst smoke, then teardown in a `finally` and verification by exact name. Nothing but this run's resources is ever created or deleted.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RESULTS_DIR } from "../lib/env.mjs";
import { BUDGETS, REFERENCE } from "../../lib/budgets.mjs";
import { accessThenDeploy, predeployStamp, publishSample, scanWranglerBundle, smoke, startupGate, versionStartupTime } from "../lib/deploy.mjs";
import { RunManifest, newRunId } from "../lib/run.mjs";
import { sanitize } from "../lib/sanitize.mjs";
import { requireServiceToken } from "../lib/service-token.mjs";
import { teardownRun } from "../lib/teardown.mjs";
import { deployedBursts } from "./burst.mjs";
import { ptColdHello } from "./cold.mjs";

/** @param {{ coldRuns?: number, bursts?: number, log?: (l: string) => void }} [o] */
export async function helloLeg({ coldRuns = 10, bursts = 50, log = console.log } = {}) {
  const runId = newRunId();
  const run = RunManifest.create(runId);
  log(`== P1 deployed hello leg, run ${runId}: worker ${run.names.worker} on ${run.names.host}`);
  /** @type {Record<string, any>} */
  const result = { runId, worker: run.names.worker, host: run.names.host, startedAt: new Date().toISOString(), steps: {} };
  /** @type {unknown} */
  let failure = null;
  let teardown = { ok: false, lines: /** @type {string[]} */ ([]) };
  try {
    result.steps.publish = await publishSample(log);
    result.steps.bundleScan = await scanWranglerBundle("11.0.0", log);
    if (result.steps.bundleScan.unreviewed !== 0) throw new Error("the Wrangler bundle has unreviewed cfw-scan findings");
    result.steps.predeploy = await predeployStamp(log);
    const token = await requireServiceToken();
    log(`service token ${"cfnet-spikes"}: present (id ${token.id.slice(0, 8)}…, secret read from the spikes secrets file, never printed)`);
    const deploy = await accessThenDeploy(run, token.id, `e2e ${runId} hello`, log);
    const versionReported = await versionStartupTime(run.names.worker);
    result.steps.deploy = { versionId: deploy.versionId, startupTimeMs: deploy.startupTimeMs, versionReportedStartupTimeMs: versionReported.startupTimeMs, uploadRawKiB: deploy.uploadRawKiB, uploadGzipKiB: deploy.uploadGzipKiB, deployWallMs: deploy.deployWallMs };
    const startupMs = versionReported.startupTimeMs ?? deploy.startupTimeMs;
    result.steps.startupGate = { startupTimeMs: startupMs, gate: startupGate(startupMs), failMs: BUDGETS.startupMs, reference: REFERENCE.startupMs };
    log(`startup gate: ${startupMs} ms -> ${result.steps.startupGate.gate} (gate ${BUDGETS.startupMs} ms)`);
    if (result.steps.startupGate.gate === "fail") throw new Error(`Worker Startup Time ${startupMs} ms exceeds the ${BUDGETS.startupMs} ms gate`);
    result.steps.smoke = await smoke(run.names.host, token, log);
    if (!result.steps.smoke.ok) throw new Error("smoke checks failed");
    result.steps.ptCold = await ptColdHello({ run, token, runs: coldRuns, log });
    result.steps.burst = await deployedBursts({ names: run.names, token, bursts, log });
  } catch (e) {
    failure = e;
    result.failure = String(/** @type {any} */ (e)?.stack ?? e).split("\n").slice(0, 8).join("\n");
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
    const file = join(RESULTS_DIR, `p1-hello-${runId}.json`);
    writeFileSync(file, sanitize(JSON.stringify(result, null, 2)) + "\n");
    log(`results written to ${file}`);
  }
  return { ok: !failure && teardown.ok, result };
}
