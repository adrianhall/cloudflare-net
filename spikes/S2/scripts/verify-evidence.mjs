// Read-only teardown evidence: `spike verify` for each S2 Worker name plus the Durable Object namespaces of the account
// (listing is complete: paginated). Usage: node scripts/verify-evidence.mjs > results/teardown-<date>.log
import { spawnSync } from "node:child_process";
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { accountId, cfApiList } from "@cfnet/spikes-shared/lib/cloudflare.mjs";

loadRepoEnv();
console.log(`# ${new Date().toISOString()}`);
let failed = false;
for (const name of ["cfnet-s2", "cfnet-s2-use"]) {
  const r = spawnSync("spike", ["verify"], { encoding: "utf8", env: { ...process.env, SPIKE_WORKER: name } });
  process.stdout.write(r.stdout);
  if (r.status !== 0) failed = true;
}
const ns = await cfApiList(`/accounts/${accountId()}/workers/durable_objects/namespaces`).catch((e) => ({ error: String(e) }));
if (ns.error) console.log(`durable object namespaces: could not list (${ns.error.slice(0, 160)})`);
else {
  const mine = ns.items.filter((n) => /^cfnet-s2(-|$)/.test(n.script ?? ""));
  console.log(`durable object namespaces: ${mine.length ? "STILL EXIST " + mine.map((n) => `${n.script}:${n.class}`) : "none of cfnet-s2*"} (${ns.items.length} namespaces listed over ${ns.pages} page(s))`);
  if (mine.length) failed = true;
}
// Workflows and D1 are not handled by `spike teardown`; verify them by exact name (complete listings).
const wf = await cfApiList(`/accounts/${accountId()}/workflows`).catch((e) => ({ error: String(e) }));
if (wf.error) console.log(`workflows: could not list (${wf.error.slice(0, 160)})`);
else {
  const mine = wf.items.filter((w) => /^(s2-order-workflow|cfnet-s2-.*-order-workflow)$/.test(w.name));
  console.log(`workflows s2-order-workflow, cfnet-s2-use-order-workflow: ${mine.length ? "STILL EXIST " + mine.map((w) => w.name) : "gone"} (${wf.items.length} workflows listed over ${wf.pages} page(s))`);
  if (mine.length) failed = true;
}
const d1 = await cfApiList(`/accounts/${accountId()}/d1/database`).catch((e) => ({ error: String(e) }));
if (d1.error) console.log(`d1: could not list (${d1.error.slice(0, 160)})`);
else {
  const mine = d1.items.filter((d) => d.name === "cfnet-s2-db");
  console.log(`d1 database cfnet-s2-db: ${mine.length ? "STILL EXISTS" : "gone"} (${d1.items.length} databases listed over ${d1.pages} page(s))`);
  if (mine.length) failed = true;
}
process.exit(failed ? 1 : 0);
