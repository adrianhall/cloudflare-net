// Deployed: send `n` sequential /stats requests and record the isolate ids and linear memory: does an isolate whose
// linear memory starts at a given size (EmccInitialHeapSize) stay alive between requests, or is it replaced?
//   SPIKE_WORKER=cfnet-s8-v node scripts/survive.mjs [--n 8] [--label deployed-survive-init192]
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { makeRemote } from "./remote.mjs";
import { writeResult } from "./results.mjs";
loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const n = Number(opt("n", 8)), label = opt("label", "deployed-survive");
const remote = await makeRemote();
const rows = [];
for (let i = 0; i < n; i++) {
  const r = await remote.get("/stats");
  const row = { i, status: r.status, isolate: r.json?.isolateId, isolateRequests: r.json?.isolateRequests, variant: r.json?.variant, linearMB: r.json ? r.json.linearBytes / 1048576 : null, ms: r.totalMs, body: r.json ? undefined : r.text.slice(0, 200) };
  rows.push(row);
  console.log(JSON.stringify(row));
}
writeResult(`${label}.json`, { label, when: new Date().toISOString(), worker: remote.worker, rows });
