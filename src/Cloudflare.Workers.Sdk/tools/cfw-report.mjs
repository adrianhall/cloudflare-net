#!/usr/bin/env node
// @ts-check
// cfw-report: size report and budget gate (spec §9.1 steps 5-6). Writes size-report.json and size-report.md to --reports-dir (outside the
// Worker folder), prints a console table and copies verify-stamp.mjs, cfw-scan.mjs, cfw-nodecompat.mjs, cfw-startup.mjs (+ diag.mjs, data/) into <reports-dir>/tools/ for the
// template's npm `predeploy` script and the bundle scan after `cf build` (DEC-76).
// The budget gate fails with CFW2001 (Error mode), reports a warning (Warning mode) or is skipped (Off) when the uncompressed
// total, or a per-asset cap, is exceeded.
// Usage: node cfw-report.mjs --worker-dir <dir> --reports-dir <dir> [--budget-kb N] [--budget-mode Error|Warning|Off] [--aot]
//          [--runtime-version v] [--asset-budgets "name=KB;name=KB"] [--baseline <size-report.json>]
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { formatError, formatWarning } from "./diag.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    out[key] = key === "aot" ? true : argv[++i];
  }
  return out;
}

/** @param {string} dir @param {string} root @returns {string[]} */
function listFiles(dir, root = dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...listFiles(path, root));
    else out.push(relative(root, path).split(sep).join("/"));
  }
  return out;
}

const kib = (/** @type {number} */ bytes) => (bytes / 1024).toFixed(1);

/**
 * Builds the size report of a worker folder (deterministic: sorted, no timestamps).
 * @param {{ workerDir: string, budgetKb: number, budgetMode: string, aot: boolean, runtimeVersion: string, assetBudgets: Record<string, number> }} o
 */
export function buildReport(o) {
  const files = listFiles(o.workerDir).map((path) => {
    const bytes = readFileSync(join(o.workerDir, path));
    return {
      path,
      bytes: bytes.length,
      gzip: gzipSync(bytes, { level: 9 }).length,
      brotli: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }).length,
    };
  });
  const sum = (/** @type {typeof files} */ fs, /** @type {"bytes" | "gzip" | "brotli"} */ k) => fs.reduce((n, f) => n + f[k], 0);
  const hostFiles = files.filter((f) => ["host.mjs", "host-entries.mjs", "host-imports.mjs", "host-scheduler.mjs", "worker.mjs"].includes(f.path));
  const total = sum(files, "bytes");
  /** @type {{ code: string, message: string }[]} */
  const violations = [];
  if (o.budgetKb > 0 && total > o.budgetKb * 1024) violations.push({ code: "CFW2001", message: `Worker folder is ${kib(total)} KiB uncompressed, over the budget of ${o.budgetKb} KiB (CloudflareSizeBudgetKB)` });
  for (const [name, capKb] of Object.entries(o.assetBudgets)) {
    for (const f of files.filter((x) => x.path.split("/").pop()?.replace(/\.bin$/, "").startsWith(name) || x.path.endsWith(name))) {
      if (f.bytes > capKb * 1024) violations.push({ code: "CFW2001", message: `${f.path} is ${kib(f.bytes)} KiB, over its cap of ${capKb} KiB (CloudflareAssetBudgets)` });
    }
  }
  return {
    report: {
      version: 1,
      aot: o.aot,
      runtime: o.runtimeVersion,
      budget: { kb: o.budgetKb, mode: o.budgetMode },
      total: { bytes: total, gzip: sum(files, "gzip"), brotli: sum(files, "brotli") },
      host: { bytes: sum(hostFiles, "bytes"), files: hostFiles.map((f) => f.path) },
      files,
    },
    violations,
  };
}

/** @param {ReturnType<typeof buildReport>["report"]} r @param {any} [baseline] */
function renderMarkdown(r, baseline) {
  const rows = [...r.files].sort((a, b) => b.bytes - a.bytes).slice(0, 12).map((f) => `| \`${f.path}\` | ${kib(f.bytes)} | ${kib(f.gzip)} |`);
  const lines = [
    "# Worker size report",
    "",
    `- Mode: ${r.aot ? "AOT" : "interpreter (JIT)"}; runtime pack ${r.runtime}`,
    `- Upload (uncompressed): **${kib(r.total.bytes)} KiB** (${(r.total.bytes / 1048576).toFixed(2)} MiB); gzip ${kib(r.total.gzip)} KiB; brotli ${kib(r.total.brotli)} KiB (informational)`,
    `- Budget: ${r.budget.kb} KiB (${r.budget.mode})`,
    `- Host JavaScript (host, entries, imports, worker): ${kib(r.host.bytes)} KiB`,
  ];
  if (baseline) lines.push(`- Baseline total: ${kib(baseline.total.bytes)} KiB (${r.total.bytes - baseline.total.bytes >= 0 ? "+" : ""}${kib(r.total.bytes - baseline.total.bytes)} KiB)`);
  lines.push("", "| File | KiB | gzip KiB |", "| --- | ---: | ---: |", ...rows, "");
  return lines.join("\n");
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  const workerDir = resolve(String(a["worker-dir"]));
  const reportsDir = resolve(String(a["reports-dir"]));
  const budgetMode = String(a["budget-mode"] ?? "Error");
  /** @type {Record<string, number>} */
  const assetBudgets = {};
  for (const part of String(a["asset-budgets"] ?? "").split(";")) {
    const [name, kb] = part.split("=");
    if (name && Number(kb) > 0) assetBudgets[name.trim()] = Number(kb);
  }
  const { report, violations } = buildReport({ workerDir, budgetKb: Number(a["budget-kb"] ?? 0), budgetMode, aot: a.aot === true, runtimeVersion: String(a["runtime-version"] ?? ""), assetBudgets });
  /** @type {any} */
  const baseline = a.baseline && existsSync(String(a.baseline)) ? JSON.parse(readFileSync(String(a.baseline), "utf8")) : undefined;
  mkdirSync(join(reportsDir, "tools"), { recursive: true });
  writeFileSync(join(reportsDir, "size-report.json"), JSON.stringify({ ...report, startupBudgetMs: Number(a["startup-budget-ms"] ?? 500) }, null, 2) + "\n");
  writeFileSync(join(reportsDir, "size-report.md"), renderMarkdown(report, baseline));
  cpSync(join(here, "verify-stamp.mjs"), join(reportsDir, "tools/verify-stamp.mjs"));
  cpSync(join(here, "cfw-scan.mjs"), join(reportsDir, "tools/cfw-scan.mjs"));
  cpSync(join(here, "cfw-nodecompat.mjs"), join(reportsDir, "tools/cfw-nodecompat.mjs"));
  cpSync(join(here, "cfw-startup.mjs"), join(reportsDir, "tools/cfw-startup.mjs"));
  cpSync(join(here, "diag.mjs"), join(reportsDir, "tools/diag.mjs"));
  cpSync(join(here, "runtime-version.mjs"), join(reportsDir, "tools/runtime-version.mjs"));
  cpSync(join(here, "data"), join(reportsDir, "tools/data"), { recursive: true });

  console.log(`cfw-report: ${report.files.length} files, ${kib(report.total.bytes)} KiB uncompressed (${(report.total.bytes / 1048576).toFixed(2)} MiB), gzip ${kib(report.total.gzip)} KiB, host JS ${kib(report.host.bytes)} KiB, budget ${report.budget.kb} KiB (${budgetMode}), ${report.aot ? "AOT" : "JIT"}`);
  for (const f of [...report.files].sort((x, y) => y.bytes - x.bytes).slice(0, 8)) console.log(`  ${f.path.padEnd(48)} ${kib(f.bytes).padStart(9)} KiB  gzip ${kib(f.gzip).padStart(8)} KiB`);
  let failed = false;
  if (budgetMode !== "Off") {
    for (const v of violations) {
      if (budgetMode === "Warning") console.log(formatWarning(v.code, v.message, "cfw-report"));
      else {
        console.error(formatError(v.code, v.message, "cfw-report"));
        failed = true;
      }
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exit(main());
