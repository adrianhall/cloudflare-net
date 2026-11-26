// Condenses out/matrix-<env>-<mode>.json files into markdown tables (for the result doc) and writes the sanitised copies to results/.
// Usage: node scripts/summarize.mjs [local|deployed]   (reads out/, writes results/matrix-<env>-<mode>.json with the host name removed)
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const env = process.argv[2] ?? "local";
const modes = ["pump", "mutex", "mutexpoll", "mutexlinger", "mutexfifo", "keepalive", "ctx", "gate"];
const files = modes.filter((m) => readdirSync("out").includes(`matrix-${env}-${m}.json`));
const data = Object.fromEntries(files.map((m) => [m, JSON.parse(readFileSync(`out/matrix-${env}-${m}.json`, "utf8"))]));
// Some local runs were split per target (ctx: worker first, then do-rpc); merge `<mode>-worker` into `<mode>`.
for (const m of files) {
  const extra = `out/matrix-${env}-${m}-worker.json`;
  if (readdirSync("out").includes(`matrix-${env}-${m}-worker.json`)) {
    const w = JSON.parse(readFileSync(extra, "utf8"));
    data[m].results.push(...w.results);
    data[m].throughput.push(...w.throughput);
    writeFileSync(`results/matrix-${env}-${m}-worker.json`, JSON.stringify({ ...w, base: "local cf dev" }, null, 1) + "\n");
  }
}
for (const m of files) {
  const d = data[m];
  d.base = env === "local" ? "local cf dev" : "<deployed custom domain>";
  writeFileSync(`results/matrix-${env}-${m}.json`, JSON.stringify(d, null, 1) + "\n");
}
const pct = (a, b) => (b ? `${a}/${b}` : "n/a");
for (const target of ["worker", "do-rpc", "do-fetch"]) {
  console.log(`\n### ${env} ${target}: fully-OK bursts / counted bursts (requests ok / total)\n`);
  console.log("| mode | shape | K=2 | K=4 | K=8 | K=16 |\n|---|---|---|---|---|---|");
  for (const m of files) for (const shape of ["equal", "uneven", "mixed"]) {
    const cells = [2, 4, 8, 16].map((k) => {
      const r = data[m].results.find((x) => x.target === target && x.shape === shape && x.k === k);
      if (!r) return "-";
      const g = r.grp?.groups ? ` grp ${r.grp.okInGroups}/${r.grp.inGroups}` : "";
      return `${pct(r.okBursts, r.countedBursts)} (${pct(r.reqOk, r.reqTotal)})${r.stoppedEarly ? "*" : ""}${env === "deployed" && target === "worker" ? g : ""}`;
    });
    console.log(`| ${m} | ${shape} | ${cells.join(" | ")} |`);
  }
}
console.log(`\n### ${env} latency of async requests (client-side ms, p50/p95; equal shape, 100 ms managed delay)\n`);
console.log("| mode | target | K=2 | K=4 | K=8 | K=16 |\n|---|---|---|---|---|---|");
for (const m of files) for (const target of ["worker", "do-rpc", "do-fetch"]) {
  const cells = [2, 4, 8, 16].map((k) => {
    const r = data[m].results.find((x) => x.target === target && x.shape === "equal" && x.k === k);
    return r && r.latencyAsync.n ? `${r.latencyAsync.p50}/${r.latencyAsync.p95}` : "-";
  });
  console.log(`| ${m} | ${target} | ${cells.join(" | ")} |`);
}
console.log(`\n### ${env} throughput (closed loop, async 50 ms managed delay unless "sync"; req/s, failures)\n`);
console.log("| mode | target | async C=1 | async C=4 | async C=16 | sync C=16 |\n|---|---|---|---|---|---|");
for (const m of files) for (const target of ["worker", "do-rpc", "do-fetch"]) {
  const t = (kind, c) => data[m].throughput.find((x) => x.target === target && x.kind === kind && x.concurrency === c);
  const f = (x) => (x ? `${x.reqPerSec} (${x.fail} fail)` : "-");
  console.log(`| ${m} | ${target} | ${f(t("async", 1))} | ${f(t("async", 4))} | ${f(t("async", 16))} | ${f(t("sync", 16))} |`);
}
