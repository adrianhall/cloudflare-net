// Saves a sanitised copy of what `cf build` handed over: Build Output v1 config.json + worker.config.json, and a module table
// (hash prefix kept short, types, sizes). Usage: node scripts/capture-config.mjs <label>   -> results/generated-config-<label>.json
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const label = process.argv[2] ?? "default";
const root = ".cloudflare/output/v1";
const clean = (s) => s.replace(/\.cfapps\.uk/g, ".<domain>");
const read = (f) => JSON.parse(clean(readFileSync(join(root, f), "utf8")));
const worker = read("workers/default/worker.config.json");
const modules = Object.entries(worker.manifest.modules).map(([name, m]) => ({
  name: name.replace(/^[0-9a-f]{40}-/, "<sha1>-"),
  type: m.type,
  bytes: statSync(join(root, "workers/default/bundle", name)).size,
}));
writeFileSync(`results/generated-config-${label}.json`, JSON.stringify({ buildOutputConfig: read("config.json"), worker: { ...worker, manifest: { ...worker.manifest, modules: undefined } }, modules }, null, 2) + "\n");
console.log(`results/generated-config-${label}.json: ${modules.length} modules, types ${[...new Set(modules.map((m) => m.type))]}`);
