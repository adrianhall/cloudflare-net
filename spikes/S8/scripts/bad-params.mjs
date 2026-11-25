// Local: which MONO_GC_PARAMS keys the wasm runtime accepts. Each value starts a fresh `cf dev`; records the first request's
// result and the first console lines the runtime wrote (Mono's own warning/abort text).
import { startDev } from "./lib.mjs";
import { writeResult } from "./results.mjs";
const values = ["nursery-size=2m", "bogus=1", "mode=throughput", "mode=pause:30", "minor=split", "major=marksweep-conc", "default-allowance-ratio=1.5", "soft-heap-limit=48m", "max-heap-size=96m", "wbarrier=remset"];
const rows = [];
for (const gc of values) {
  const d = await startDev();
  const r = await d.get(`/stats?gc=${encodeURIComponent(gc)}`);
  const h = await d.get("/hostlog");
  await d.stop();
  const row = { gc, status: r.status, ok: r.status === 200, text: r.status === 200 ? undefined : r.text.slice(0, 200), head: (h.json?.consoleHead ?? []).slice(0, 2).map((l) => l.replace(/\n[\s\S]*/, "").slice(0, 200)) };
  rows.push(row);
  console.log(JSON.stringify(row));
}
writeResult("local-gc-params-accepted.json", { when: new Date().toISOString(), rows });
