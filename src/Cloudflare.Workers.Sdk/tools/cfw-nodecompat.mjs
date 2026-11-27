#!/usr/bin/env node
// @ts-check
// cfw-nodecompat: the Node-compat guard of US-RT-09 (DEC-46, CFW2010). Self-contained: publish copies this file to bin/worker.reports/tools/ (the template's `predeploy` runs it).
// For compatibility dates from 2026-08-04 on, `nodejs_compat` / `nodejs_compat_v2` are on by default, `process.versions.node` is then defined and the .NET loader takes its Node code
// paths (and the P5/P6 patches fail with `process.exit(1)`); `no_nodejs_compat` + `no_nodejs_compat_v2` keep it on the Workers shell path.
//   node cfw-nodecompat.mjs --scan <cloudflare.config.ts>   heuristic text scan of the user's config at publish: prints `warning CFW2010`, exit 0. It cannot see computed configs.
//   node cfw-nodecompat.mjs <.cloudflare/output>            the authoritative check: reads the config the cf CLI evaluated (workers/<name>/worker.config.json, written by `cf build`) and
//                                                           exits 1 with `error CFW2010` when Node compat is effectively on, whatever the config's source looked like.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatError, formatWarning } from "./diag.mjs";

/** Compatibility date from which the Node compat flags are on by default. */
export const NODE_COMPAT_DEFAULT_DATE = "2026-08-04";
const OFF_FLAGS = ["no_nodejs_compat", "no_nodejs_compat_v2"];
const ON_FLAGS = ["nodejs_compat", "nodejs_compat_v2"];

/**
 * Whether Node compat is effectively on for a compatibility date and flag list.
 * @param {{ date: string | null, flags: string[] }} config
 * @returns {{ on: boolean, reason: string }}
 */
export function nodeCompatState({ date, flags }) {
  const explicit = flags.filter((f) => ON_FLAGS.includes(f));
  if (explicit.length > 0) return { on: true, reason: `the config enables ${explicit.join(" and ")}` };
  if (date !== null && date >= NODE_COMPAT_DEFAULT_DATE) {
    const missing = OFF_FLAGS.filter((f) => !flags.includes(f));
    if (missing.length > 0) return { on: true, reason: `compatibility date ${date} is on or after ${NODE_COMPAT_DEFAULT_DATE}, when Node compat became the default, and the flags lack ${missing.join(" and ")}` };
  }
  return { on: false, reason: "Node compat is off" };
}

/**
 * Reads the compat date and flags out of the text of a cloudflare.config.ts. `date` and `flags` are null when they are not literal (computed, imported, spread): the scan cannot judge them.
 * @param {string} text
 * @returns {{ date: string | null, flags: string[] | null, flagsPresent: boolean }}
 */
export function parseConfigText(text) {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const date = /compatibilityDate\s*:\s*["'`](\d{4}-\d{2}-\d{2})["'`]/.exec(stripped)?.[1] ?? null;
  const flagsMatch = /compatibilityFlags\s*:\s*\[([^\]]*)\]/.exec(stripped);
  const flagsPresent = /compatibilityFlags\s*:/.test(stripped);
  if (!flagsMatch) return { date, flags: null, flagsPresent };
  const body = flagsMatch[1];
  // Only plain string literals count: a spread or an identifier in the list makes the list computed.
  const computed = body.split(",").some((item) => item.trim() !== "" && !/^["'`][^"'`$]*["'`]$/.test(item.trim()));
  return { date, flags: computed ? null : [...body.matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1]), flagsPresent };
}

/**
 * The publish-time heuristic: a warning text when the literal parts of the config re-enable Node compat or omit the flags with a compat date from 2026-08-04, else null.
 * @param {string} text
 * @returns {string | null}
 */
export function scanConfigText(text) {
  const { date, flags, flagsPresent } = parseConfigText(text);
  if (flags !== null) {
    const state = nodeCompatState({ date, flags });
    return state.on ? `Node compat looks enabled (${state.reason}): the .NET loader would detect Node (process.versions.node) and take its Node paths. Set compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"] (this check reads literal values only; run \`npm run predeploy\` for the check of the evaluated config).` : null;
  }
  if (!flagsPresent && date !== null && date >= NODE_COMPAT_DEFAULT_DATE) {
    return `compatibilityDate ${date} is on or after ${NODE_COMPAT_DEFAULT_DATE}, when Node compat became the default, and the config sets no compatibilityFlags: add ["no_nodejs_compat", "no_nodejs_compat_v2"] so the .NET loader stays on the Workers shell path.`;
  }
  return null;
}

/**
 * The cf-evaluated configs of a `cf build` output folder.
 * @param {string} outputDir `.cloudflare/output`
 * @returns {{ file: string, date: string | null, flags: string[] }[]}
 */
export function readEvaluatedConfigs(outputDir) {
  /** @type {{ file: string, date: string | null, flags: string[] }[]} */
  const found = [];
  const workers = join(outputDir, "v1/workers");
  if (!existsSync(workers)) return found;
  for (const name of readdirSync(workers).sort()) {
    const file = join(workers, name, "worker.config.json");
    if (!existsSync(file)) continue;
    const json = JSON.parse(readFileSync(file, "utf8"));
    found.push({ file, date: typeof json.compatibilityDate === "string" ? json.compatibilityDate : null, flags: Array.isArray(json.compatibilityFlags) ? json.compatibilityFlags.map(String) : [] });
  }
  return found;
}

/**
 * The authoritative check over the evaluated configs; an empty output folder is an error (nothing was checked).
 * @param {string} outputDir
 * @returns {{ ok: boolean, lines: string[] }}
 */
export function checkOutput(outputDir) {
  const configs = readEvaluatedConfigs(outputDir);
  if (configs.length === 0) return { ok: false, lines: [formatError("CFW2010", `no evaluated worker config found under ${outputDir}/v1/workers (run \`cf build\` first): the Node compat check has nothing to read`, outputDir)] };
  /** @type {string[]} */
  const lines = [];
  let ok = true;
  for (const c of configs) {
    const state = nodeCompatState({ date: c.date, flags: c.flags });
    if (state.on) {
      ok = false;
      lines.push(formatError("CFW2010", `Node compat is effectively on in the evaluated config (${state.reason}; compatibilityDate ${c.date ?? "unset"}, flags [${c.flags.join(", ")}]): the .NET loader would detect Node and take its Node paths. Set compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"].`, c.file));
    } else lines.push(`cfw-nodecompat: ${c.file}: Node compat is off (compatibilityDate ${c.date ?? "unset"}, flags [${c.flags.join(", ")}])`);
  }
  return { ok, lines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  if (args[0] === "--scan") {
    const file = resolve(args[1] ?? "cloudflare.config.ts");
    if (existsSync(file)) {
      const message = scanConfigText(readFileSync(file, "utf8"));
      if (message) console.log(formatWarning("CFW2010", message, file));
    }
    process.exit(0);
  }
  const r = checkOutput(resolve(args[0] ?? ".cloudflare/output"));
  for (const l of r.lines) (r.ok ? console.log : console.error)(l);
  process.exit(r.ok ? 0 : 1);
}
