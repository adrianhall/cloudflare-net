// Round-3 C2: classify the failed probes of c2.mjs runs. Usage: node scripts/c2-analyze.mjs out/c2-a.json out/c2-b.json out/c2-c.json [--out results/c2-summary.json]
// classes: hit      failure on the isolate that held the stuck call / was force-recycled (server-attributed by header);
//          suspect  failure on another isolate whose own header says state=suspect (a leftover of an earlier rep: with RECYCLE=0 a suspect isolate stays in rotation);
//          harm     failure on another isolate that was OK before the event and reports state ok / no state: REAL neighbour harm;
//          platform failure without headers (platform error page, 1101/1102): attributed through Workers Logs (c2-telemetry.mjs).
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const files = (outIdx >= 0 ? args.slice(0, outIdx) : args).filter((a) => a.endsWith(".json"));
const out = [];
for (const f of files) {
  const d = JSON.parse(readFileSync(f, "utf8"));
  for (const r of d.rows) {
    const goodBefore = new Set(r.probes.filter((p) => p.sentAtMs < r.eventAtMs && p.ok && p.isolate).map((p) => p.isolate));
    const after = r.probes.filter((p) => p.sentAtMs >= r.eventAtMs);
    const failed = after.filter((p) => !p.ok);
    const cls = { hit: 0, suspect: 0, harm: 0, platform: 0 };
    const harmful = [];
    for (const p of failed) {
      if (!p.isolate) cls.platform++;
      else if (p.isolate === r.hitIsolate) cls.hit++;
      else if (p.state === "suspect") cls.suspect++;
      else { cls.harm++; harmful.push({ rid: p.rid, isolate: p.isolate, state: p.state, goodBefore: goodBefore.has(p.isolate), sync: p.sync, async: p.async }); }
    }
    out.push({ file: f.replace(/^.*\//, ""), control: r.control, rep: r.rep, hitIsolate: r.hitIsolate, probesAfter: after.length, failed: failed.length, ...cls, coldProbesAfter: after.filter((p) => p.cold).length, coldFailed: failed.filter((p) => p.cold).length, isolatesAnsweringAfter: new Set(after.map((p) => p.isolate).filter(Boolean)).size, harmful });
  }
}
for (const r of out) console.log(`${r.file} control ${r.control} rep ${r.rep}: probes ${r.probesAfter}, failed ${r.failed} = hit ${r.hit}, leftover-suspect ${r.suspect}, REAL neighbour harm ${r.harm}, platform-text ${r.platform}; cold probes ${r.coldProbesAfter} (failed ${r.coldFailed}); isolates answering ${r.isolatesAnsweringAfter}`);
const tot = (c) => out.filter((r) => r.control === c).reduce((a, r) => ({ probes: a.probes + r.probesAfter, failed: a.failed + r.failed, hit: a.hit + r.hit, suspect: a.suspect + r.suspect, harm: a.harm + r.harm, platform: a.platform + r.platform, cold: a.cold + r.coldProbesAfter }), { probes: 0, failed: 0, hit: 0, suspect: 0, harm: 0, platform: 0, cold: 0 });
for (const c of ["a", "b", "c"]) if (out.some((r) => r.control === c)) console.log(`TOTAL control ${c}:`, JSON.stringify(tot(c)));
const o = args.indexOf("--out"); if (o >= 0) writeFileSync(args[o + 1], JSON.stringify({ rows: out, totals: { a: tot("a"), b: tot("b"), c: tot("c") } }, null, 1) + "\n");
