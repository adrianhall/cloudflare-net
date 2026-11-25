// Local link-flag matrix: for each published variant (scripts/build-all.sh), stage it and run fresh-isolate scenarios.
//   node scripts/link-matrix.mjs [--variants base,init16,...] [--gc "<MONO_GC_PARAMS>"] [--label link-matrix]
// Per variant: baseline (linear, managed, first-request ms), step60, mixed, and three fill-until-failure runs
// (large arrays, many small objects, retained step results). Output: results/local-<label>.json.
import { spawnSync } from "node:child_process";
import { startDev, mb } from "./lib.mjs";
import { WORKLOADS, drive, fill } from "./workloads.mjs";
import { writeResult } from "./results.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const variants = opt("variants", "base,init16,init64,init128,max64,max96,max112,icu,bootgc").split(",");
const gc = opt("gc", "");
const label = opt("label", "link-matrix");
const ARGS = { base: [], init16: ["--init", "16"], init64: ["--init", "64"], init128: ["--init", "128"], max64: ["--max", "64"], max96: ["--max", "96"], max112: ["--max", "112"], icu: ["--icu"], bootgc: ["--bootgc", "nursery-size=1m,soft-heap-limit=48m"] };

const rows = [];
for (const v of variants) {
  const r = spawnSync("node", ["scripts/build.mjs", "--variant", v, "--stage-only", ...(ARGS[v] ?? [])], { encoding: "utf8" });
  if (r.status !== 0) { console.log(`stage ${v} failed:\n${r.stdout.slice(-400)}${r.stderr.slice(-400)}`); continue; }
  const wasmBytes = Number(/"wasmBytes":(\d+)/.exec(r.stdout)?.[1]);
  const q = gc ? `?gc=${encodeURIComponent(gc)}` : "";
  const row = { variant: v, gc: gc || "(default)", wasmBytes };
  // baseline + workloads: a fresh isolate each
  for (const [name, run] of [
    ["baseline", async (d) => {
      const t0 = Date.now();
      const s = await d.get(`/stats${q}`);
      return { firstRequestMs: Date.now() - t0, linearMB: s.json.linearBytes / 1048576, managedMB: Math.round(s.json.managed.managedHeapBytes / 104857.6) / 10, availableMB: s.json.managed.gcMemoryInfo.available / 1048576, devLogWarnings: undefined };
    }],
    ["step60", async (d) => { await d.get(`/stats${q}`); const x = await drive(d.get, WORKLOADS.step60()); delete x.samples; return x; }],
    ["mixed", async (d) => { await d.get(`/stats${q}`); const x = await drive(d.get, WORKLOADS.mixed()); delete x.samples; return x; }],
    ["fill-large", async (d) => { await d.get(`/stats${q}`); return fill(d.get, { kind: "large", chunkMB: 4, maxMB: 300 }); }],
    ["fill-small", async (d) => { await d.get(`/stats${q}`); return fill(d.get, { kind: "small", maxMB: 300 }); }],
    ["fill-step", async (d) => { await d.get(`/stats${q}`); return fill(d.get, { kind: "step", maxMB: 300 }); }],
  ]) {
    const d = await startDev();
    try { row[name] = await run(d); } catch (e) { row[name] = { error: String(e.message ?? e).slice(0, 300) }; }
    await d.stop();
    const out = row[name];
    const brief = name === "baseline" ? `linear ${out.linearMB} managed ${out.managedMB} avail ${out.availableMB} first ${out.firstRequestMs} ms` : name.startsWith("fill") ? `stop ${JSON.stringify(out.stop)?.slice(0, 140)} last managed ${out.lastManagedMB} linear ${out.lastLinearMB}` : `peak ${out.peakLinearMB} end ${out.endLinearMB} managed ${out.endManagedMB} gc ${out.gcTotals} fail ${out.failures}`;
    console.log(`${v} ${name}: ${out.error ?? brief}`);
  }
  rows.push(row);
}
writeResult(`local-${label}.json`, { label, when: new Date().toISOString(), note: "one fresh cf dev isolate per scenario; firstRequestMs is local and noisy", rows });
