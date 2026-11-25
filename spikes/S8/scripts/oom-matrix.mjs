// Local OOM behaviour: `max-heap-size` (MONO_GC_PARAMS) versus the link-time cap, for three retained-allocation shapes.
// The link-time cap rows need the variant staged first (build.mjs --variant max96 --stage-only --max 96); this script runs
// whatever is staged and labels the rows with `--label`.
//   node scripts/oom-matrix.mjs --label base --gc "max-heap-size=64m"
import { startDev } from "./lib.mjs";
import { fill } from "./workloads.mjs";
import { writeResult } from "./results.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const gc = opt("gc", "");
const label = opt("label", "oom");
const rows = [];
for (const kind of ["large", "small", "step"]) {
  const d = await startDev();
  let res;
  try {
    await d.get(`/stats${gc ? `?gc=${encodeURIComponent(gc)}` : ""}`);
    res = await fill(d.get, { kind, chunkMB: 4, maxMB: 250 });
  } catch (e) { res = { error: String(e.message).slice(0, 200) }; }
  await d.stop();
  const { steps, ...rest } = res;
  console.log(`${label} gc=[${gc}] ${kind}: ${JSON.stringify(rest.stop)} last managed ${rest.lastManagedMB} linear ${rest.lastLinearMB}; after: ${(rest.after ?? []).map((a) => `${a.path}=${a.status}`).join(" ")}`);
  rows.push({ label, gc: gc || "(default)", kind, ...rest });
}
writeResult(`local-oom-${label}.json`, { label, gc, when: new Date().toISOString(), rows });
