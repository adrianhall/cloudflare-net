// Deployed: single-request touched allocation of n MiB for several n, each followed by a /stats probe. Brackets the in-request
// hard limit (1102) for one request on a fresh isolate. A request that succeeds leaves an over-limit isolate that is replaced
// before the next request (observed), so each n starts fresh when isolateRequests == 1 on the probe.
//   SPIKE_WORKER=cfnet-s8 node scripts/hard-limit.mjs 200 210 220 230 240 [--prefix ""] [--label deployed-hard-limit]
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
import { makeRemote } from "./remote.mjs";
import { writeResult } from "./results.mjs";
loadRepoEnv();
const argv = process.argv.slice(2);
const label = argv.includes("--label") ? argv[argv.indexOf("--label") + 1] : "deployed-hard-limit";
const prefix = argv.includes("--prefix") ? argv[argv.indexOf("--prefix") + 1] : "";
const ns = argv.filter((a, i) => /^\d+$/.test(a) && argv[i - 1] !== "--label" && argv[i - 1] !== "--prefix").map(Number);
const remote = await makeRemote();
const MiB = 1048576;
const rows = [];
for (const n of ns) {
  const pre = await remote.get(`${prefix}/stats`);
  const a = await remote.get(`${prefix}/alloc?kind=touch&n=${n}&size=${MiB}&retain=1&bucket=x`);
  const post = await remote.get(`${prefix}/stats`);
  const row = { n, preIsolateRequests: pre.json?.isolateRequests, status: a.status, linearMB: a.json ? Math.round(a.json.linearBytes / MiB * 10) / 10 : null, body: a.json ? undefined : a.text.trim(), postIsolateRequests: post.json?.isolateRequests, samePostIsolate: post.json?.isolateId === a.json?.isolateId, ms: a.totalMs };
  rows.push(row);
  console.log(JSON.stringify(row));
}
writeResult(`${label}.json`, { label, when: new Date().toISOString(), worker: remote.worker, prefix, rows });
