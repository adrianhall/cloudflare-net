// Deployed load run of the allocation workloads on one worker variant. Every workload starts on a fresh isolate (a JS-only
// /suicide request makes the platform replace the isolate: error 1102 for that one request) so linear-memory peaks are
// attributable to the workload. Sequential requests only.
//   SPIKE_WORKER=cfnet-s8-v node scripts/deployed-load.mjs --label deployed-load-base [--workloads step60,d1,...]
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { makeRemote } from "./remote.mjs";
import { WORKLOADS, drive } from "./workloads.mjs";
import { writeResult } from "./results.mjs";
loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const label = opt("label", "deployed-load");
const names = opt("workloads", "step60,d1,small,large,mixed,liveChurn").split(",");
const collectAfter = argv.includes("--collect-after");
const remote = await makeRemote();
const rows = [];
let variantInfo = null;
for (const w of names) {
  await remote.get("/suicide?mb=600"); // expected: HTTP 503 error code 1102 (isolate replaced)
  const first = await remote.get("/stats");
  variantInfo ??= { variant: first.json?.variant, gcRequested: first.json?.gcRequested };
  const t0 = Date.now();
  const res = await drive(remote.get, WORKLOADS[w](), { after: collectAfter ? "/collect" : null });
  const wallMs = Date.now() - t0;
  delete res.samples;
  const row = { workload: w, startIsolate: first.json?.isolateId, startLinearMB: first.json ? first.json.linearBytes / 1048576 : null, wallMs, ...res };
  rows.push(row);
  console.log(`${w}: isolates ${row.isolates.length} (${row.isolates.join(",")}) peak linear ${row.peakLinearMB} MB end managed ${row.endManagedMB} gc ${row.gcTotals} failures ${row.failures} ${row.firstFailure ? JSON.stringify(row.firstFailure) : ""} wall ${wallMs} ms`);
}
writeResult(`${label}.json`, { label, when: new Date().toISOString(), worker: remote.worker, ...variantInfo, collectAfterEachStep: collectAfter, note: "fresh isolate per workload (JS /suicide before it); wallMs is external and includes network", rows });
