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
 * @param {{ log?: (line: string) => void, deps?: { runCommand?: typeof runCommand, listAll?: typeof listAll } }} [o] `deps` are test seams
 * @returns {Promise<{ ok: boolean, lines: string[] }>}
 */
export async function teardownRun(run, { log = console.log, deps = {} } = {}) {
  const exec = deps.runCommand ?? runCommand;
  const list = deps.listAll ?? listAll;
  loadRepoEnv();
  const { names } = run;
  if (!OWNED_NAME.test(names.worker)) throw new Error(`refusing to tear down ${names.worker}: not an e2e-owned name`);
  const planned = (/** @type {string} */ type) => run.resources.some((r) => r.type === type && r.state !== "deleted");
  /** @type {string[]} */
  const problems = [];
  log(`== teardown ${names.worker} (run ${run.runId})`);

  // 0. Detach the Worker from its queue (exact per-run name, only if this run recorded it): a Worker that is a queue consumer cannot be deleted while it is attached
  // ([10064] "Cannot delete this Worker as it is a consumer for a Queue"), and the queue cannot be deleted while a Worker still has a binding to it ([11005]): the consumer goes
  // first, then the Worker, then the queue.
  if (planned("queue") && names.queue) {
    try {
      const { queues } = await list();
      for (const q of (queues?.items ?? []).filter((x) => x.queue_name === names.queue || x.name === names.queue)) {
        for (const c of (q.consumers ?? []).filter((/** @type {any} */ x) => x.script === names.worker)) {
          await cfApi("DELETE", `/accounts/${accountId()}/queues/${q.queue_id ?? q.id}/consumers/${c.consumer_id}`, { allow404: true });
          log(`detached ${names.worker} as a consumer of queue ${names.queue}`);
        }
      }
    } catch (e) {
      problems.push(`queue consumer removal failed: ${String(e)}`);
    }
  }

  // 1. Worker (exact name). `--force` is required for non-interactive runs.
  if (planned("worker") || planned("custom-domain")) {
    const r = await exec("cf", ["workers", "delete", names.worker, "--force"], { cwd: run.dir, timeoutMs: 5 * 60 * 1000, env: process.env });
    log(`cf workers delete ${names.worker}: exit ${r.code}${r.timedOut ? " (timed out)" : ""}`);
    if (r.code !== 0) log(r.output.split("\n").slice(-6).join("\n"));
    // Access protects the Worker: it must not be removed while the Worker may still be serving. Stop here, keep the manifest, let a later teardown finish.
    const { scripts } = await list();
    const stillListed = scripts.items.some((x) => x.id === names.worker || x.name === names.worker);
    // A Worker that was never uploaded (the deploy failed before it) answers 10007 "does not exist": it is gone, and Access can go.
    const neverExisted = r.code !== 0 && /\[10007\]|does not exist on your account/.test(r.output) && !stillListed;
    if ((r.code !== 0 && !neverExisted) || stillListed) {
      const reason = `the Worker ${names.worker} ${stillListed ? "is still listed" : "delete failed"}; Access was NOT removed (the Worker must stay behind it). Fix the cause and run: node eng/e2e/cli/e2e.mjs teardown ${run.runId}`;
      log(`TEARDOWN INCOMPLETE: ${reason}`);
      run.note("teardown", { gone: false, problems: [reason] });
      return { ok: false, lines: [reason] };
    }
  }

  // 1b. The Workflow (exact name): it outlives the Worker that declared it, so it is deleted explicitly (after the Worker, before Access).
  if (planned("workflow") && names.workflow) {
    const r = await exec("cf", ["workflows", "delete", names.workflow, "--force"], { cwd: run.dir, timeoutMs: 5 * 60 * 1000, env: process.env });
    log(`cf workflows delete ${names.workflow}: exit ${r.code}${r.timedOut ? " (timed out)" : ""}`);
    if (r.code !== 0) log(r.output.split("\n").slice(-6).join("\n"));
  }

  // 1c. The Queue itself (after the Worker and its binding are gone), by the id found for the exact per-run name.
  if (planned("queue") && names.queue) {
    try {
      const { queues } = await list();
      for (const q of (queues?.items ?? []).filter((x) => x.queue_name === names.queue || x.name === names.queue)) {
        await cfApi("DELETE", `/accounts/${accountId()}/queues/${q.queue_id ?? q.id}`, { allow404: true });
        log(`deleted queue ${names.queue}`);
      }
    } catch (e) {
      problems.push(`queue removal failed: ${String(e)}`);
    }
  }

  // 2. The custom domain, only if the Worker delete left it attached (exact hostname, recorded by this run).
  if (planned("custom-domain")) {
    const { domains } = await list();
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

  // 4. The D1 database (only after the Worker and Access are gone: nothing may still be bound to it), by the id found for the exact recorded name.
  if (planned("d1") && names.d1) {
    try {
      const { databases } = await list();
      for (const db of databases.items.filter((x) => x.name === names.d1)) {
        await cfApi("DELETE", `/accounts/${accountId()}/d1/database/${db.uuid ?? db.id}`, { allow404: true });
        log(`deleted d1 database ${names.d1}`);
      }
    } catch (e) {
      problems.push(`d1 removal failed: ${String(e)}`);
    }
  }

  // 5. Verify by exact name from complete listings.
  const v = await verifyGone(names);
  for (const line of v.lines) log(line);
  if (v.gone) for (const r of run.resources) run.record(r.type, r.name, "deleted");
  else problems.push("resources still exist after teardown");
  for (const p of problems) log(`teardown: ${p}`);
  run.note("teardown", { gone: v.gone, problems });
  return { ok: v.gone && problems.length === 0, lines: v.lines };
}
