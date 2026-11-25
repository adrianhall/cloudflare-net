// Pools the raw runs of several result files of the same scenario (independent batches) and re-digests them.
// Usage: node scripts/pool.mjs results/pooled-<name>.json results/a.json results/b.json
import { readFileSync, writeFileSync } from "node:fs";
import { digest } from "./digest.mjs";

const [out, ...inputs] = process.argv.slice(2);
const docs = inputs.map((f) => JSON.parse(readFileSync(f, "utf8")));
const scenario = docs[0].scenario;
if (docs.some((d) => d.scenario !== scenario)) throw new Error("mixed scenarios");
const runs = docs.flatMap((d, b) => d.runs.map((r) => ({ ...r, batch: b + 1, run: r.run + b * 1000 })));
const pooled = { scenario, label: `pooled(${inputs.map((f) => f.replace(/^results\//, "")).join(" + ")})`, mode: docs[0].mode, worker: docs[0].worker, generatedAt: new Date().toISOString(), note: "runs are in the input files; this file holds the digest only", ...digest(scenario, runs) };
writeFileSync(out, JSON.stringify(pooled, null, 1) + "\n");
console.log(`wrote ${out}: ${runs.length} runs from ${inputs.length} batches`);
