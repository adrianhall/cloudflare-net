// Read-only teardown evidence: harness verify for cfnet-s5 and cfnet-s5-many, Workflows, Queues, DO namespaces.
// Usage (from spikes/S5): node scripts/teardown-evidence.mjs     Writes results/teardown-*.log (sanitised).
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const clean = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\.cfapps\.uk/g, ".<domain>").replace(/[0-9a-f]{32}/g, "<id32>");
const run = (cmd, args, env = {}) => spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, ...env } });
const stamp = new Date().toISOString();
const names = (text, key) => [...text.matchAll(new RegExp(`"${key}": "([^"]+)"`, "g"))].map((m) => m[1]);

for (const worker of ["cfnet-s5", "cfnet-s5-many"]) {
  const r = run("npx", ["spike", "verify"], { SPIKE_WORKER: worker });
  writeFileSync(`results/teardown-verify-${worker}.log`, `# ${stamp}  SPIKE_WORKER=${worker} npx spike verify (exit ${r.status})\n${clean(r.stdout + r.stderr)}`);
  console.log(`verify ${worker}: exit ${r.status}`);
}
const wf = run("npx", ["cf", "workflows", "list"]);
const queues = run("npx", ["cf", "queues", "list"]);
const dos = run("node", ["scripts/api-get.mjs", "workers/durable_objects/namespaces"]);
const wfNames = names(wf.stdout, "name");
const qNames = names(queues.stdout, "queue_name");
const doRows = [...dos.stdout.matchAll(/"script": "([^"]*)"/g)].map((m) => m[1]);
const body = [
  `# ${stamp}`,
  `cf workflows list: ${wfNames.length} workflow(s) in the account; names: ${JSON.stringify(wfNames)}; matching cfnet-s5*: ${wfNames.filter((n) => n.startsWith("cfnet-s5")).length}`,
  `cf queues list: ${qNames.length} queue(s) in the account; names: ${JSON.stringify(qNames)}; matching cfnet-s5*: ${qNames.filter((n) => n.startsWith("cfnet-s5")).length}`,
  `DO namespaces (workers/durable_objects/namespaces): ${doRows.length} in the account; scripts: ${JSON.stringify([...new Set(doRows)])}; matching cfnet-s5*: ${doRows.filter((n) => n.startsWith("cfnet-s5")).length}`,
].join("\n");
writeFileSync("results/teardown-workflows-queues-do.log", body + "\n");
console.log(body);
