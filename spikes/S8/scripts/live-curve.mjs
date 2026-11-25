// Live-heap to linear-memory curve (local): retain data in chunks, GC after every chunk, and record
// (managed heap after a full GC = live data, linear memory). Shows how many MB of linear memory one live MB costs.
//   node scripts/live-curve.mjs [--gc "<MONO_GC_PARAMS>"] [--label live-curve]
import { startDev } from "./lib.mjs";
import { writeResult } from "./results.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const configs = opt("gc", "default;nursery-size=1m").split(";").map((c) => (c === "default" ? "" : c));
const label = opt("label", "live-curve");
const MiB = 1048576;
const KINDS = { small: "/alloc?kind=small&n=10000&size=10&retain=1&bucket=live", large: "/alloc?kind=large&n=2&size=1048576&retain=1&bucket=live", step: "/alloc?kind=step&n=1&size=1048576&retain=1&bucket=live", d1: "/alloc?kind=d1&n=50&size=0&retain=1&bucket=live" };

const rows = [];
for (const gc of configs) {
  for (const [kind, q] of Object.entries(KINDS)) {
    const d = await startDev();
    const points = [];
    try {
      await d.get(`/stats${gc ? `?gc=${encodeURIComponent(gc)}` : ""}`);
      for (let i = 0; i < 400; i++) {
        const r = await d.get(q);
        if (r.status !== 200 || r.json.errorType) break;
        const c = await d.get("/collect");
        const live = c.json.heapAfter / MiB;
        if (i % 2 === 0) points.push({ liveMB: Math.round(live * 10) / 10, linearMB: Math.round((c.json.linearBytes / MiB) * 10) / 10 });
        if (live > 100) break;
      }
    } catch (e) { points.push({ error: String(e.message).slice(0, 200) }); }
    await d.stop();
    const last = points.at(-1);
    console.log(`${gc || "(default)"} ${kind}: ${points.length} points, last live ${last?.liveMB} MB -> linear ${last?.linearMB} MB`);
    rows.push({ gc: gc || "(default)", kind, points });
  }
}
writeResult(`local-${label}.json`, { label, when: new Date().toISOString(), note: "managed heap after a full GC (= live data) versus linear memory; fresh isolate per curve", rows });
