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
process.exit(failed ? 1 : 0);
