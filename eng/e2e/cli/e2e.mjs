#!/usr/bin/env node
// e2e: the deploy harness of the Cloudflare test account (DEC-63; spec §14.9). Port of spikes/shared/cli/spike.mjs, run-based.
//
//   e2e hello    [--cold-runs 10] [--bursts 50]   the P1 deployed hello leg; always tears down (also on failure) and verifies by name
//   e2e orders                                    the P2 deployed Orders leg (ET-MIGRATE, ET-SECRETS, ET-TAIL); always tears down and verifies by name
//   e2e counter  [--cold-runs 10] [--bursts 50] [--kinds do,chain]   the P3 deployed Counter leg (ET-DO-LIFECYCLE, PT-COLD-DO, PT-COLD-CHAIN, nested bursts); always tears down
//   e2e quick                                     the P5 ET-QUICKSTART on the template output (negative CFW2014 predeploy check, then deploy via the template's npm run deploy)
//   e2e todo [--readme]                                the deployed Todo model sample (D1 migrations, npm run deploy, CRUD smoke through Access, log tail); always tears down and verifies by name
//   e2e wf                                        the P4 deployed Workflow leg (ET-WF: create, sleep, event, complete); always tears down (Worker, Workflow, Access) and verifies by name
//   e2e perf <spike|perfdo|counter> [--plan version:min:10,name:min:10] [--label L] [--publish-args "-p:..."]   the DO cold-start A/B (IMP-54 diagnosis); always tears down
//   e2e teardown <runid>                          delete a run's Worker (then Access); verify by exact name; exit 1 if anything remains
//   e2e verify   <runid>                          read-only: complete paginated listings, exit 1 if the run's resources exist
//   e2e list                                      run manifests on this machine
//   e2e memory   [--cells hello,todo,counter,onboarding]   deployed isolate memory from the GraphQL Analytics API (IMP-80), normal builds, under load; always tears down
//   e2e memory-read <result file>   read the analytics again for a finished memory cell (writes memory-late-<cell>-<runid>.json)
//   e2e reap     [--older-than-hours 24] [--delete]   cfw-e2e- resources older than N hours (DRY RUN unless --delete)
import { RunManifest } from "../lib/run.mjs";
import { loadRepoEnv } from "../lib/env.mjs";
import { teardownRun } from "../lib/teardown.mjs";
import { reap, verifyGone } from "../lib/verify.mjs";
import { helloLeg } from "../scenarios/hello.mjs";
import { counterLeg } from "../scenarios/counter.mjs";
import { ordersLeg } from "../scenarios/orders.mjs";
import { memoryLeg, readLate } from "../scenarios/memory.mjs";
import { perfLeg } from "../scenarios/perf.mjs";
import { wfLeg } from "../scenarios/wf.mjs";
import { quickLeg } from "../scenarios/quick.mjs";
import { todoLeg } from "../scenarios/todo.mjs";

loadRepoEnv();
const [, , cmd, ...rest] = process.argv;
const opt = (/** @type {string} */ name, /** @type {string} */ dflt) => (rest.includes(`--${name}`) ? rest[rest.indexOf(`--${name}`) + 1] : dflt);
const runId = rest.find((a) => !a.startsWith("--") && /^[a-z0-9]{8}$/.test(a));

const commands = {
  async hello() {
    const r = await helloLeg({ coldRuns: Number(opt("cold-runs", "10")), bursts: Number(opt("bursts", "50")) });
    process.exitCode = r.ok ? 0 : 1;
  },
  async orders() {
    const r = await ordersLeg();
    process.exitCode = r.ok ? 0 : 1;
  },
  async counter() {
    const r = await counterLeg({ coldRuns: Number(opt("cold-runs", "10")), bursts: Number(opt("bursts", "50")), kinds: opt("kinds", "do,chain").split(","), publishArgs: opt("publish-args", "") ? opt("publish-args", "").split(" ") : [] });
    process.exitCode = r.ok ? 0 : 1;
  },
  async wf() {
    const r = await wfLeg();
    process.exitCode = r.ok ? 0 : 1;
  },
  async quick() {
    const r = await quickLeg();
    process.exitCode = r.ok ? 0 : 1;
  },
  async todo() {
    const r = await todoLeg({ readme: rest.includes("--readme") });
    process.exitCode = r.ok ? 0 : 1;
  },
  async perf() {
    const variant = rest.find((a) => !a.startsWith("--")) ?? "";
    const publishArgs = opt("publish-args", "") ? opt("publish-args", "").split(" ") : [];
    const r = await perfLeg({ variant, plan: opt("plan", "") || undefined, label: opt("label", variant), publishArgs });
    process.exitCode = r.ok ? 0 : 1;
  },
  async memory() {
    const r = await memoryLeg({ cells: opt("cells", "hello,todo,counter,onboarding").split(",") });
    process.exitCode = r.ok ? 0 : 1;
  },
  async "memory-read"() {
    await readLate(rest.find((a) => !a.startsWith("--")) ?? "");
  },
  async teardown() {
    if (!runId) throw new Error("usage: e2e teardown <runid>");
    const r = await teardownRun(RunManifest.load(runId));
    process.exitCode = r.ok ? 0 : 1;
  },
  async verify() {
    if (!runId) throw new Error("usage: e2e verify <runid>");
    const v = await verifyGone(RunManifest.load(runId).names);
    for (const l of v.lines) console.log(l);
    process.exitCode = v.gone ? 0 : 1;
  },
  async list() {
    for (const id of RunManifest.list()) {
      const m = RunManifest.load(id);
      console.log(`${id}  ${m.names.worker}  live: ${m.live.map((r) => `${r.type}:${r.state}`).join(", ") || "none"}`);
    }
  },
  async reap() {
    await reap({ olderThanHours: Number(opt("older-than-hours", "24")), remove: rest.includes("--delete") });
  },
};

if (!(cmd in commands)) {
  console.error("usage: e2e <hello|orders|counter|wf|quick|todo|perf|memory|teardown|verify|list|reap> [options]");
  process.exit(2);
}
await commands[/** @type {keyof typeof commands} */ (cmd)]();
