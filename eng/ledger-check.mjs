// MT-LEDGER (spec §20): the dependency ledger. Every managed assembly in a published sample must be listed in eng/ledger.json with its reason;
// a new one fails CI until it is reviewed and recorded. Measured sizes are checked for growth beyond the tolerance.
//   node eng/ledger-check.mjs            check the published samples against the ledger
//   node eng/ledger-check.mjs --update   rewrite the measured sizes from the size reports (keeps the reasons)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ledgerPath = join(root, "eng/ledger.json");

/** @param {string} sample @returns {{ total: any, assemblies: Record<string, number> } | null} measured sizes from the sample's size report */
export function measure(sample, base = root) {
  const file = join(base, "samples", sample, "bin/worker.reports/size-report.json");
  if (!existsSync(file)) return null;
  const report = JSON.parse(readFileSync(file, "utf8"));
  /** @type {Record<string, number>} */
  const assemblies = {};
  for (const f of report.files) if (f.path.startsWith("dotnet/managed/")) assemblies[f.path.slice("dotnet/managed/".length).replace(/\.bin$/, "")] = f.bytes;
  return { total: report.total, assemblies };
}

/**
 * @param {any} ledger
 * @param {Record<string, { total: any, assemblies: Record<string, number> }>} measured
 * @returns {string[]} problems
 */
export function check(ledger, measured) {
  /** @type {string[]} */
  const problems = [];
  for (const [sample, m] of Object.entries(measured)) {
    for (const [name, bytes] of Object.entries(m.assemblies)) {
      const entry = ledger.assemblies[name];
      if (!entry) problems.push(`${sample}: assembly ${name} (${bytes} bytes) is not in the ledger; review it and add it with a reason`);
      else if (!entry.samples.includes(sample)) problems.push(`${sample}: assembly ${name} is in the ledger only for ${entry.samples.join(", ")}`);
      else if (entry.measured?.[sample] && bytes > entry.measured[sample] * (1 + ledger.tolerance)) problems.push(`${sample}: ${name} grew from ${entry.measured[sample]} to ${bytes} bytes (tolerance ${ledger.tolerance * 100}%)`);
    }
    const recorded = ledger.samples[sample]?.totalBytes;
    if (recorded && m.total.bytes > recorded * (1 + ledger.tolerance)) problems.push(`${sample}: total grew from ${recorded} to ${m.total.bytes} bytes`);
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  /** @type {Record<string, any>} */
  const measured = {};
  for (const sample of Object.keys(ledger.samples)) {
    const m = measure(sample);
    if (!m) {
      console.error(`ledger-check: ${sample} is not published (no size report); run dotnet publish first`);
      process.exit(2);
    }
    measured[sample] = m;
  }
  if (process.argv.includes("--update")) {
    for (const [sample, m] of Object.entries(measured)) {
      ledger.samples[sample] = { totalBytes: m.total.bytes, gzipBytes: m.total.gzip, brotliBytes: m.total.brotli };
      for (const [name, bytes] of Object.entries(m.assemblies)) (ledger.assemblies[name] ??= { reason: "TODO: review", samples: [] }).measured = { ...ledger.assemblies[name].measured, [sample]: bytes };
    }
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n");
    console.log("ledger-check: ledger updated");
  } else {
    const problems = check(ledger, measured);
    for (const p of problems) console.error(`ledger-check: ${p}`);
    if (problems.length) process.exit(1);
    console.log(`ledger-check: ${Object.keys(measured).join(", ")} match the ledger`);
  }
}
