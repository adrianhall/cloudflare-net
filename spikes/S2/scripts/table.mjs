// Prints a compact per-run table and the p50/p95 summary from a results/<scenario>-<label>.json file.
// Usage: node scripts/table.mjs results/hello-default.json
import { readFileSync } from "node:fs";
const d = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (!d.coldRuns) { console.log(JSON.stringify(d, null, 1)); process.exit(0); }
const cols = ["run", "valid", "workerWarm", "doIsolateFresh", "startupTimeMs", "workerCpuMs", "workerWallMs", "doCpuMs", "doWallMs", "sumCpuMs", "extTtfbMs", "extTtfbAfterTlsMs", "extTotalMs"];
console.log(cols.join("\t"));
for (const c of d.coldRuns) console.log(cols.map((k) => c[k] ?? "").join("\t"));
const s = d.summary;
for (const [k, v] of Object.entries(s)) if (v?.n !== undefined) console.log(k.padEnd(28), `n=${v.n} min=${v.min} p50=${v.p50} p95=${v.p95} max=${v.max}`);
console.log("warmRequest2:", JSON.stringify(s.warmRequest2), "\nwarmRequest10:", JSON.stringify(s.warmRequest10));
console.log("colos:", [...new Set(d.coldRuns.map((c) => c.colo))].join(","), "rays:", [...new Set(d.coldRuns.map((c) => c.cfRay?.split("-")[1]))].join(","));
