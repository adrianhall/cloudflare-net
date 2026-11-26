// Round-2 review item 7: trace a FAILING equal-delay `keepalive` run (K=3, 200 ms) instead of attributing it by analogy. Repeats on fresh isolates until one run has a
// failing request (max 12 attempts) and saves its trace: results/trace-keepalive-equal-fail.txt. Usage: node scripts/rootcause-keepalive-fail.mjs
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";

const get = async (base, p, t = 6000) => {
  const t0 = performance.now();
  try {
    const r = await fetch(base + p, { signal: AbortSignal.timeout(t) });
    return { s: r.status, ms: Math.round(performance.now() - t0), b: (await r.text()).replace(/\s+/g, " ").trim().slice(0, 110) };
  } catch (e) {
    return { s: 0, ms: Math.round(performance.now() - t0), b: String(e).slice(0, 60) };
  }
};
let ok = 0;
for (let attempt = 1; attempt <= 12; attempt++) {
  const d = await startDev({ mode: "keepalive", trace: "1", port: 8810 });
  try {
    await get(d.base, "/async?ms=20");
    await get(d.base, "/trace?clear=1");
    const rs = await Promise.all([1, 2, 3].map(() => get(d.base, "/async?ms=200")));
    if (rs.every((r) => r.s === 200)) { ok++; continue; }
    const tr = await (await fetch(d.base + "/trace")).json();
    const lines = [
      "# keepalive, K=3 EQUAL async (200 ms): a run with a failing request",
      `# attempt ${attempt} of up to 12 (${ok} earlier attempts were fully OK). Compare with trace-keepalive-equal-ok.txt.`,
      "", "## responses", ...rs.map((r) => `${r.s} ${r.ms} ms ${r.b}`), "", "## trace events", ...tr.events.filter((e) => e.ev !== "step").map((e) => JSON.stringify(e)),
    ];
    writeFileSync("results/trace-keepalive-equal-fail.txt", lines.join("\n") + "\n");
    console.log(`failing run found at attempt ${attempt}: statuses ${rs.map((r) => r.s)}`);
    process.exitCode = 0;
    break;
  } finally {
    stopDev(d);
  }
}
