// Steady-state isolate churn: N sequential requests to an already-warm deployment, once over ONE keep-alive connection
// (a single curl process with many URLs) and once with a NEW connection per request (one curl process each).
// --label N names the output file. Records the isolate id of every response. Usage: node scripts/steady.mjs [--n 100] [--path /js]
// Only one request is in flight at any time.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { loadRepoEnv, spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { resolveHost, timedCurl } from "@cfnet/spikes-shared/lib/measure.mjs";
import { HEADERS_FILE } from "@cfnet/spikes-shared/lib/service-token.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const n = Number(opt("n", 100));
const path = opt("path", "/js");
const worker = spikeWorkerName("cfnet-s2");
const host = spikeHostname(worker);
const ip = await resolveHost(host);
const stamp = Date.now().toString(36);

function tally(label, bodies, extra = {}) {
  const rows = bodies.map((b) => JSON.parse(b));
  const ids = rows.map((r) => r.isolate);
  const distinct = new Set(ids);
  const switches = ids.filter((id, i) => i > 0 && id !== ids[i - 1]).length;
  return {
    label,
    requests: rows.length,
    distinctIsolates: distinct.size,
    requestsOnNewIsolate: rows.filter((r) => r.firstRequestInIsolate).length,
    isolateSwitches: switches,
    isolateSequence: ids.map((id) => id.slice(0, 4)).join(" "),
    ...extra,
  };
}

// One connection: curl reuses it for every URL given in one invocation.
const urls = Array.from({ length: n }, (_, i) => `https://${host}${path}?rid=steady-ka-${stamp}-${i}`);
const ka = spawnSync("curl", ["-s", "-m", "120", "-H", `@${HEADERS_FILE}`, ...(ip ? ["--resolve", `${host}:443:${ip}`] : []), "-w", "\n", ...urls], { encoding: "utf8", maxBuffer: 64e6 });
const kaBodies = ka.stdout.split("\n").filter((l) => l.startsWith("{"));
const keepAlive = tally("one keep-alive connection", kaBodies);

const newBodies = [];
for (let i = 0; i < n; i++) newBodies.push(timedCurl(host, ip, `${path}?rid=steady-new-${stamp}-${i}`).body.trim());
const newConn = tally("new connection per request", newBodies.filter((b) => b.startsWith("{")));

const doc = { worker, path, generatedAt: new Date().toISOString(), note: "sequential, one request in flight; timing relative to the deploy is in specs/spike-s2-result.md section 4.6", keepAlive, newConn };
writeFileSync(`results/steady-state-${opt("label", "1")}.json`, JSON.stringify(doc, null, 1) + "\n");
console.log(JSON.stringify({ keepAlive: { ...keepAlive, isolateSequence: undefined }, newConn: { ...newConn, isolateSequence: undefined } }, null, 1));
