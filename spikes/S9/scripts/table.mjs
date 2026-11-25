// Builds the markdown tables for specs/spike-s9-result.md from results/*.json (no measurement happens here).
//   node scripts/table.mjs
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { allCases, OPTION_LABEL } from "./cases.mjs";

const med = (v) => { const s = v.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2) + (s.length % 2 ? 0 : 0)] : NaN; };
const mb = (b) => (b / 1048576).toFixed(1);
const kb = (b) => (b / 1024).toFixed(1);

const localFiles = readdirSync("results").filter((f) => /^local-local-r\d+\.json$/.test(f));
const locals = localFiles.map((f) => JSON.parse(readFileSync(`results/${f}`, "utf8")));
const dep = existsSync("results/deployed.json") ? JSON.parse(readFileSync("results/deployed.json", "utf8")) : null;

const lines = [];
lines.push(`Local runs: ${localFiles.length} (one fresh isolate per case per run). Cells show the median of the runs that succeeded.`);
lines.push("");
lines.push("| Payload | Dir | Option | alloc/op (managed) | 1st-op alloc | peak heap sampled | heap after GC | linear MB (base → after n ops) | gen0/gen1/gen2 GCs over n | local ms/op (noisy) | deployed CPU µs/op (platform) p25–p75 |");
lines.push("|---|---|---|---:|---:|---:|---:|---|---|---:|---|");
for (const c of allCases()) {
  if (c.na) { lines.push(`| ${c.p} | ${c.dir} | ${OPTION_LABEL[c.opt]} | n/a | | | | | | | ${c.na.slice(0, 60)}… |`); continue; }
  const rs = locals.map((l) => l.cases.find((x) => x.p === c.p && x.dir === c.dir && x.opt === c.opt)).filter((x) => x && !x.error);
  if (!rs.length) { lines.push(`| ${c.p} | ${c.dir} | ${OPTION_LABEL[c.opt]} | (no local data) |`); continue; }
  const m = (f) => med(rs.map(f));
  const d = dep?.rows.find((x) => x.p === c.p && x.dir === c.dir && x.opt === c.opt);
  const gcs = rs[0].many.gc.join("/");
  lines.push(`| ${c.p} | ${c.dir === "de" ? "deser" : "ser"} | ${OPTION_LABEL[c.opt]} | ${Math.round(m((x) => x.many.allocPerOp))} B | ${Math.round(m((x) => x.one.allocThread))} B | ${mb(m((x) => x.many.heapPeakSampled))} MB | ${mb(m((x) => x.afterGc.managedHeap))} MB | ${mb(m((x) => x.afterLoad.linearBytes))} → ${mb(m((x) => x.afterMany.linearBytes))} | ${gcs} (n=${rs[0].n}) | ${m((x) => x.many.localMsPerOp).toFixed(3)} | ${d ? `${d.usPerOp.median} (${d.usPerOp.p25}–${d.usPerOp.p75}), n=${d.n}, ${d.requests - d.coldExcluded} warm req` : "—"} |`);
}
console.log(lines.join("\n"));

console.log("\n\nSize table:\n");
console.log("| Variant | total raw | Δ raw vs none | total gzip | Δ gzip vs none | assemblies | warnings |\n|---|---:|---:|---:|---:|---|---:|");
const sizes = {};
for (const v of ["none", "a", "b", "c", "d", "all"]) if (existsSync(`results/size-${v}.json`)) sizes[v] = JSON.parse(readFileSync(`results/size-${v}.json`, "utf8"));
for (const [v, s] of Object.entries(sizes)) {
  if (!s.total) { console.log(`| ${v} | build failed |`); continue; }
  const base = sizes.none?.total;
  const asm = s.files.filter((f) => f.file.endsWith(".dll") && !/CoreLib|HelloWorker/.test(f.file)).map((f) => `${f.file.replace(/\.dll$/, "")} ${kb(f.raw)}`).join("; ");
  const core = s.files.find((f) => /CoreLib/.test(f.file));
  console.log(`| ${v} | ${s.total.raw} | ${base ? "+" + (s.total.raw - base.raw) : ""} | ${s.total.gzip} | ${base ? "+" + (s.total.gzip - base.gzip) : ""} | CoreLib ${kb(core.raw)}; ${asm} | ${s.warnings.length} |`);
}
