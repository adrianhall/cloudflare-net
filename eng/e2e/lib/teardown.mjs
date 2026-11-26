// Teardown of one run: Worker first (stops serving), then its custom domain if the Worker delete left it, then Access; then verification
// by exact name with complete listings. Only resources recorded in the run manifest (and matching the owned-name pattern) are touched.
import { runCommand } from "../../lib/proc.mjs";
import { reconcileAccess } from "./access.mjs";
import { accountId, cfApi } from "./cloudflare.mjs";
import { loadRepoEnv } from "./env.mjs";
import { OWNED_NAME } from "./run.mjs";
import { requireServiceToken } from "./service-token.mjs";
import { listAll, verifyGone } from "./verify.mjs";

/**
 * @param {import("./run.mjs").RunManifest} run
 * @param {{ log?: (line: string) => void }} [o]
 * @returns {Promise<{ ok: boolean, lines: string[] }>}
 */
export async function teardownRun(run, { log = console.log } = {}) {
  loadRepoEnv();
  const { names } = run;
  if (!OWNED_NAME.test(names.worker)) throw new Error(`refusing to tear down ${names.worker}: not an e2e-owned name`);
  const planned = (/** @type {string} */ type) => run.resources.some((r) => r.type === type && r.state !== "deleted");
  /** @type {string[]} */
  const problems = [];
  log(`== teardown ${names.worker} (run ${run.runId})`);

  // 1. Worker (exact name). `--force` is required for non-interactive runs.
  if (planned("worker") || planned("custom-domain")) {
    const r = await runCommand("cf", ["workers", "delete", names.worker, "--force"], { cwd: run.dir, timeoutMs: 5 * 60 * 1000, env: process.env });
    log(`cf workers delete ${names.worker}: exit ${r.code}${r.timedOut ? " (timed out)" : ""}`);
    if (r.code !== 0) log(r.output.split("\n").slice(-6).join("\n"));
  }

  // 2. The custom domain, only if the Worker delete left it attached (exact hostname, recorded by this run).
  if (planned("custom-domain")) {
    const { domains } = await listAll();
    for (const d of domains.items.filter((x) => x.hostname === names.host && x.service === names.worker)) {
      await cfApi("DELETE", `/accounts/${accountId()}/workers/domains/${d.id}`, { allow404: true });
      log(`deleted leftover custom domain ${names.host}`);
    }
  }

  // 3. Access: application and policy (cf-access-policy remove with the run's config).
  if (planned("access-app") || planned("access-policy")) {
    try {
      const token = await requireServiceToken();
      const r = await reconcileAccess("remove", run, token.id);
      log(`cf-access-policy remove: ${r.ok ? "ok" : "FAILED"}`);
      if (!r.ok) log(r.output.split("\n").slice(-8).join("\n"));
    } catch (e) {
      problems.push(`access removal failed: ${String(e)}`);
    }
  }

  // 4. Verify by exact name from complete listings.
  const v = await verifyGone(names);
  for (const line of v.lines) log(line);
  if (v.gone) for (const r of run.resources) run.record(r.type, r.name, "deleted");
  else problems.push("resources still exist after teardown");
  for (const p of problems) log(`teardown: ${p}`);
  run.note("teardown", { gone: v.gone, problems });
  return { ok: v.gone && problems.length === 0, lines: v.lines };
}
