#!/usr/bin/env node
// @ts-check
// cfw-startup: the deploy-time startup gate (CFW2002, US-RT-03; IMP-78: one gate of 500 ms for JIT and AOT, a user decision). Self-contained: publish copies this file to
// bin/worker.reports/tools/ (the template's `postdeploy` script runs it after `npm run deploy`).
//   node cfw-startup.mjs [<.cloudflare/output>] [--ms N] [--budget-ms N] [--cf <path to cf>]
// The startup time is the platform's `startup_time_ms` of the latest version (module parse + global scope under Lazy), read with `cf workers versions get latest --worker <name>` (the
// Worker name comes from the evaluated config in the output folder), or given with --ms. Over the budget: `error CFW2002`, exit 1. The budget is --budget-ms, else the environment
// variable CFW_STARTUP_BUDGET_MS, else `startupBudgetMs` of bin/worker.reports/size-report.json (the MSBuild property CloudflareStartupBudgetMs), else 500.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatError, formatWarning } from "./diag.mjs";

export const DEFAULT_STARTUP_BUDGET_MS = 500;

/**
 * @param {number | null} ms the reported startup time
 * @param {number} budgetMs
 * @returns {"pass" | "fail" | "unknown"}
 */
export function startupVerdict(ms, budgetMs = DEFAULT_STARTUP_BUDGET_MS) {
  if (ms === null || !Number.isFinite(ms)) return "unknown";
  return ms > budgetMs ? "fail" : "pass";
}

/** Reads `startup_time_ms` from the output of `cf workers versions get`. @param {string} text @returns {number | null} */
export function parseStartupMs(text) {
  const m = /"startup_time_ms"\s*:\s*(\d+)/.exec(text) ?? /startup[_ ]time[_ ]ms\D+(\d+)/i.exec(text) ?? /Worker Startup Time:\s*(\d+)\s*ms/i.exec(text);
  return m ? Number(m[1]) : null;
}

/** The Worker names of the evaluated configs of a `cf build` output folder. @param {string} outputDir @returns {string[]} */
export function workerNames(outputDir) {
  const workers = join(outputDir, "v1/workers");
  if (!existsSync(workers)) return [];
  return readdirSync(workers)
    .map((d) => join(workers, d, "worker.config.json"))
    .filter((f) => existsSync(f))
    .map((f) => String(JSON.parse(readFileSync(f, "utf8")).name ?? ""))
    .filter(Boolean);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const opt = (/** @type {string} */ name) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
  const positional = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  const outputDir = resolve(positional ?? ".cloudflare/output");
  let budget = Number(opt("budget-ms") ?? process.env.CFW_STARTUP_BUDGET_MS ?? NaN);
  if (!Number.isFinite(budget)) {
    const report = resolve("bin/worker.reports/size-report.json");
    budget = existsSync(report) && Number.isFinite(Number(JSON.parse(readFileSync(report, "utf8")).startupBudgetMs)) ? Number(JSON.parse(readFileSync(report, "utf8")).startupBudgetMs) : DEFAULT_STARTUP_BUDGET_MS;
  }
  /** @type {number | null} */
  let ms = opt("ms") !== undefined ? Number(opt("ms")) : null;
  let worker = "the Worker";
  if (ms === null) {
    const names = workerNames(outputDir);
    if (names.length === 0) {
      console.log(formatWarning("CFW2002", `no evaluated worker config under ${outputDir}/v1/workers (run cf build first): the startup time was not checked`, outputDir));
      process.exit(0);
    }
    worker = names[0];
    const cf = opt("cf") ?? process.env.CFW_CF ?? join(process.cwd(), "node_modules/.bin/cf");
    const r = spawnSync(cf, ["workers", "versions", "get", "latest", "--worker", worker], { encoding: "utf8", timeout: 180000, env: process.env, cwd: dirname(outputDir) });
    ms = parseStartupMs(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  }
  const verdict = startupVerdict(ms, budget);
  if (verdict === "fail") {
    console.error(formatError("CFW2002", `${worker} reports a Worker Startup Time of ${ms} ms, over the budget of ${budget} ms (CloudflareStartupBudgetMs). Startup is module parse plus global scope; check for work at module scope, and try CloudflareAot=false (AOT adds about 25 ms).`, outputDir));
    process.exit(1);
  }
  if (verdict === "unknown") console.log(formatWarning("CFW2002", `${worker}: the startup time could not be read from the platform; it was not checked against the ${budget} ms budget`, outputDir));
  else console.log(`cfw-startup: ${worker} Worker Startup Time ${ms} ms (budget ${budget} ms): ok`);
  process.exit(0);
}
