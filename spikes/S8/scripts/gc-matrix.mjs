// Local MONO_GC_PARAMS matrix on the current staged build: one fresh `cf dev` isolate per (config, workload).
//   node scripts/gc-matrix.mjs [--label gc-matrix] [--configs "a;b;c"] [--workloads step60,d1,...]
// Output: results/local-<label>.json. Memory and GC counts are deterministic enough; `localMs` is noisy (shared machine).
import { startDev } from "./lib.mjs";
import { WORKLOADS, drive } from "./workloads.mjs";
import { writeResult } from "./results.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const label = opt("label", "gc-matrix");
const configs = opt("configs") ? opt("configs").split(";").map((c) => (c === "default" ? "" : c)) : ["", "nursery-size=1m", "nursery-size=2m", "nursery-size=8m", "soft-heap-limit=32m", "soft-heap-limit=64m", "nursery-size=2m,soft-heap-limit=48m", "nursery-size=1m,soft-heap-limit=48m"];
const afterGc = argv.includes("--collect-after") ? "/collect" : null; // explicit GC.Collect after every transient step
const names = opt("workloads") ? opt("workloads").split(",") : ["step60", "d1", "small", "large", "smallRetained", "largeRetained", "mixed"];

const rows = [];
for (const gc of configs) {
  for (const w of names) {
    const d = await startDev();
    const row = { gc: gc || "(default)", workload: w, collectAfterEachStep: Boolean(afterGc) };
    try {
      const init = await d.get(`/stats${gc ? `?gc=${encodeURIComponent(gc)}` : ""}`);
      row.baseLinearMB = init.json.linearBytes / 1048576;
      row.baseManagedMB = Math.round(init.json.managed.managedHeapBytes / 104857.6) / 10;
      const t0 = Date.now();
      Object.assign(row, await drive(d.get, WORKLOADS[w](), { after: afterGc }));
      row.localMs = Date.now() - t0;
      delete row.samples;
    } catch (e) {
      row.error = String(e.message ?? e).slice(0, 300);
    }
    await d.stop();
    const log = d.log().replace(/\x1b\[[0-9;]*m/g, "");
    if (/Unknown option/.test(log)) row.paramWarning = true;
    console.log(`${row.gc} | ${w}: peak ${row.peakLinearMB} MB, end managed ${row.endManagedMB} MB, gc ${row.gcTotals}, ${row.localMs} ms, fail ${row.failures}${row.error ? " ERR " + row.error : ""}`);
    rows.push(row);
  }
}
writeResult(`local-${label}.json`, { label, when: new Date().toISOString(), note: "one fresh cf dev isolate per (config, workload); localMs is noisy and not authoritative; memory and GC counts are the result", rows });
