#!/usr/bin/env node
// @ts-check
// cfw-scan: scan built Worker output for runtime-codegen constructs that workerd forbids (US-RT-01, DEC-50, spec §6.1 rule 1).
// Hardened port of spikes/shared/cli/cfw-scan.mjs. Text-based and deliberately conservative: it reports every textual match with
// file(line,col) and a snippet. Reviewed sites are accepted only through a count-pinned allow list keyed by the tested runtime version
// (data/scan-allow.<version>.json); a changed count is the finding `allow-list-count`, a tokenizer that loses sync is `scan-error`.
// Findings are printed in the canonical MSBuild format as CFW2004 errors. Self-contained: publish copies it (with data/) to
// bin/worker.reports/tools/ for the template's `cf build` bundle scan.
//
// Usage: cfw-scan <dir-or-file>... [--json] [--allow <ruleId>[,<ruleId>...]] [--allow-file <file>] [--runtime <version>] [--allow-untested]
// Exit code: 0 = no findings, 1 = findings, 2 = usage error.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, extname, relative } from "node:path";
import { classifyRuntime, nearestTested } from "./runtime-version.mjs";

/** Rules: id, regex (global), description. Order matters only for output. */
export const RULES = [
  { id: "eval", re: /(?<![\w$.])eval\s*\(/g, desc: "direct eval(...)" },
  { id: "indirect-eval", re: /\(\s*0\s*,\s*eval\s*\)/g, desc: "indirect eval" },
  { id: "new-Function", re: /new\s+Function\s*\(/g, desc: "new Function(...)" },
  { id: "Function-call", re: /(?<![\w$.])Function\s*\(/g, desc: "Function(...) constructor call" },
  { id: "Function-ctor-chain", re: /\.constructor\s*\(\s*["'`]return/g, desc: "constructor('return ...') codegen" },
  { id: "WebAssembly.compile", re: /WebAssembly\s*\.\s*compile\s*\(/g, desc: "WebAssembly.compile(bytes)" },
  { id: "compileStreaming", re: /compileStreaming/g, desc: "WebAssembly.compileStreaming" },
  { id: "instantiateStreaming", re: /instantiateStreaming/g, desc: "WebAssembly.instantiateStreaming" },
  { id: "WebAssembly.instantiate", re: /WebAssembly\s*\.\s*instantiate\s*\(/g, desc: "WebAssembly.instantiate(...) (bytes if first arg is a buffer; a Module is fine)" },
  { id: "new-WebAssembly.Module", re: /new\s+WebAssembly\s*\.\s*Module\s*\(/g, desc: "new WebAssembly.Module(bytes)" },
  { id: "dynamic-import-nonliteral", re: /(?<![\w$.])import\s*\(\s*(?!["'`\s])/g, desc: "dynamic import() with non-literal specifier (comments are blanked before matching)" },
  // S11: .NET 10's dotnet.runtime.js had literal Node-builtin imports that only Wrangler's bundler rejected. With Node compat off none may remain.
  { id: "node-builtin-import", re: /(?<![\w$.])import\s*\(\s*(?:\/\*.*?\*\/\s*)?["'`](?:node:[^"'`]+|process|fs|url|module)["'`]\s*\)/g, desc: "literal Node-builtin import() (Node compat is off)" },
  { id: "setTimeout-string", re: /set(?:Timeout|Interval)\s*\(\s*["'`]/g, desc: "setTimeout/setInterval with a string (eval)" },
];

const SCAN_EXT = new Set([".js", ".mjs", ".cjs"]);

function* walk(p) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const e of readdirSync(p)) {
      if (e === "node_modules" || e === ".git") continue;
      yield* walk(join(p, e));
    }
  } else yield p;
}

const REGEX_PREFIX_WORDS = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "instanceof", "yield", "await"]);

/**
 * Blanks out comments (replaced by spaces, newlines kept, so offsets and line numbers are unchanged) using a small
 * tokenizer that understands single/double-quoted strings, template literals with nested `${}`, regex literals
 * (decided from the previous significant token) and `//`, `/* *\/` comments. Strings are left intact because the
 * import() rule needs to see literal specifiers.
 * @returns {{text: string, error: string | null}} error is set when the file ends inside a string, template, regex
 *   or block comment (the scanner lost sync; the caller reports that as a finding rather than guessing).
 */
export function stripComments(src) {
  const out = src.split("");
  const n = src.length;
  const ctx = []; // template/expression context stack: "tpl" | {expr: braceDepth}
  let state = "code"; // code | sq | dq | tpl | line | block | regex
  let inClass = false;
  let i = 0;
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  };
  const prevSignificant = () => {
    let k = i - 1;
    while (k >= 0 && /\s/.test(src[k]) ) k--;
    return k;
  };
  const regexAllowed = () => {
    const k = prevSignificant();
    if (k < 0) return true;
    const c = src[k];
    if (/[(,=:\[!&|?{};+\-*%<>~^]/.test(c)) return true;
    if (/[A-Za-z_$]/.test(c)) {
      let j = k;
      while (j >= 0 && /[\w$]/.test(src[j])) j--;
      return REGEX_PREFIX_WORDS.has(src.slice(j + 1, k + 1));
    }
    return false; // `)`, `]`, `}`, digits: division
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (state === "code") {
      if (c === "/" && d === "/") { const s = i; while (i < n && src[i] !== "\n") i++; blank(s, i); continue; }
      if (c === "/" && d === "*") {
        const e = src.indexOf("*/", i + 2);
        if (e < 0) { blank(i, n); return { text: out.join(""), error: "unterminated block comment" }; }
        blank(i, e + 2); i = e + 2; continue;
      }
      if (c === "'") { state = "sq"; i++; continue; }
      if (c === '"') { state = "dq"; i++; continue; }
      if (c === "`") { ctx.push("tpl"); state = "tpl"; i++; continue; }
      if (c === "/" && regexAllowed()) { state = "regex"; inClass = false; i++; continue; }
      const top = /** @type {{ expr: number } | undefined} */ (typeof ctx.at(-1) === "object" ? ctx.at(-1) : undefined);
      if (c === "{" && top) top.expr++;
      if (c === "}" && top) {
        if (top.expr === 0) { ctx.pop(); state = "tpl"; i++; continue; }
        top.expr--;
      }
      i++; continue;
    }
    if (state === "sq" || state === "dq") {
      if (c === "\\") { i += 2; continue; }
      if (c === (state === "sq" ? "'" : '"')) state = "code";
      else if (c === "\n") return { text: out.join(""), error: "unterminated string literal" };
      i++; continue;
    }
    if (state === "tpl") {
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { ctx.pop(); state = ctx.length && typeof ctx.at(-1) === "object" ? "code" : "code"; i++; continue; }
      if (c === "$" && d === "{") { ctx.push({ expr: 0 }); state = "code"; i += 2; continue; }
      i++; continue;
    }
    if (state === "regex") {
      if (c === "\\") { i += 2; continue; }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) state = "code";
      else if (c === "\n") return { text: out.join(""), error: "unterminated regex literal" };
      i++; continue;
    }
  }
  const error = state === "code" && ctx.length === 0 ? null : `file ended inside ${state === "code" ? "a template expression" : state}`;
  return { text: out.join(""), error };
}

/** Scan a JS source string; returns findings with 1-based line/col. */
export function scanSource(original) {
  const { text, error } = stripComments(original);
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const locate = (idx) => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1;
    }
    return { line: lo + 1, col: idx - lineStarts[lo] + 1 };
  };
  const out = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      const { line, col } = locate(m.index);
      const snippet = original.slice(Math.max(0, m.index - 40), m.index + 80).replace(/\s+/g, " ");
      out.push({ rule: rule.id, desc: rule.desc, line, col, snippet });
    }
  }
  if (error) out.push({ rule: "scan-error", desc: error, line: 1, col: 1, snippet: `scanner lost sync: ${error}` });
  return out.sort((a, b) => a.line - b.line || a.col - b.col);
}

/**
 * Scans files/directories and applies a count-pinned allow list. Exported so other harnesses (spikes/S11) reuse the
 * exact scanner and allow-list semantics.
 * @param {string[]} paths files or directories (relative paths are shown relative to `cwd`)
 * @param {{allow?: Set<string>, allowEntries?: Array<{file:string, rule:string, contains:string, count:number, reason?:string}>, cwd?: string}} [opts]
 * @returns {{files:number, findings:object[], accepted:object[], entryCounts:Array<{entry:object, matched:number, fileScanned:boolean}>}}
 */
export function scanPaths(paths, { allow = new Set(), allowEntries = [], cwd = process.cwd() } = {}) {
  const findings = [];
  const accepted = [];
  const scannedFiles = [];
  const matchedPerEntry = new Map(allowEntries.map((a) => [a, 0]));
  let files = 0;
  for (const root of paths) {
    for (const f of walk(root)) {
      if (!SCAN_EXT.has(extname(f))) continue;
      files++;
      scannedFiles.push(relative(cwd, f));
      const text = readFileSync(f, "utf8");
      for (const x of scanSource(text)) {
        if (allow.has(x.rule)) continue;
        const rel = relative(cwd, f);
        const hit = allowEntries.find((a) => a.rule === x.rule && rel.endsWith(a.file) && x.snippet.includes(a.contains));
        if (hit) {
          matchedPerEntry.set(hit, (matchedPerEntry.get(hit) ?? 0) + 1);
          accepted.push({ file: rel, ...x, reason: hit.reason });
        } else findings.push({ file: rel, ...x });
      }
    }
  }
  // Pinned counts: an entry whose file was scanned must match exactly `count` sites. A second site of the same kind
  // (or a vanished one) is a finding, so the allow list cannot silently cover new code.
  const entryCounts = [];
  for (const [a, n] of matchedPerEntry) {
    const fileScanned = scannedFiles.some((f) => f.endsWith(a.file));
    entryCounts.push({ entry: a, matched: n, fileScanned });
    if (fileScanned && n !== a.count) {
      findings.push({ file: a.file, line: 0, col: 0, rule: "allow-list-count", snippet: `allow entry [${a.rule}] "${a.contains}" pins ${a.count} site(s) but ${n} matched` });
    }
  }
  return { files, findings, accepted, entryCounts };
}

/**
 * CFW2014: a folder that is not a test-hooks build (its dotnet/stage-manifest.json does not say `testHooks: true`) must carry neither the hook
 * module nor a test-hooks marker or seam. Applies to Worker folders and Wrangler bundles alike.
 * @param {string[]} paths
 * @returns {{ file: string, line: number, col: number, rule: string, snippet: string }[]}
 */
export function testHookFindings(paths) {
  /** @type {any[]} */
  const found = [];
  for (const root of paths) {
    if (!existsSync(root) || !statSync(root).isDirectory()) continue;
    const manifest = join(root, "dotnet/stage-manifest.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).testHooks === true) continue;
    if (existsSync(join(root, "host-test-hooks.mjs"))) found.push({ file: join(root, "host-test-hooks.mjs"), line: 1, col: 1, rule: "CFW2014", snippet: "test-hook module in a build without CloudflareTestHooks" });
    for (const file of walk(root)) {
      if (!SCAN_EXT.has(extname(file))) continue;
      const text = readFileSync(file, "utf8");
      const m = /@cfw:test-hooks|disableLock|disableLending|testHooks\.|host-test-hooks/.exec(text);
      if (m) found.push({ file, line: text.slice(0, m.index).split("\n").length, col: 1, rule: "CFW2014", snippet: `test-hook seam (${m[0]}) in a build without CloudflareTestHooks` });
    }
  }
  return found;
}

function main(argv) {
  const paths = [];
  let json = false;
  let runtime = null;
  let allowUntested = false;
  const allow = new Set();
  const allowEntries = []; // [{file, rule, contains, count, reason}] reviewed-and-accepted findings
  let allowFile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--allow") argv[++i]?.split(",").forEach((r) => allow.add(r));
    else if (argv[i] === "--allow-file") allowFile = argv[++i];
    else if (argv[i] === "--runtime") runtime = argv[++i];
    else if (argv[i] === "--allow-untested") allowUntested = true;
    else paths.push(argv[i]);
  }
  // The allow list resolves through the same baseline as the patch counts (data/tested-runtimes.json, runtime-version.mjs):
  //  tested               its own list;
  //  untested servicing   the list of the newest tested servicing row of its major.minor (counts must match: a mismatch is an error);
  //  untested major.minor an error (CFW2008) unless --allow-untested: then the nearest tested version's list is used, count mismatches
  //                       become warnings, and any new unreviewed finding is still a CFW2004 error.
  let warnOnCountMismatch = false;
  // Without --runtime the tested runtime is read from the Worker folder of the working directory (bin/worker/dotnet/stage-manifest.json, written by publish): the template's
  // `npm run scan` is `cfw-scan .cloudflare/output` and must find the allow list of the runtime the Worker was built with.
  if (!allowFile && !runtime) {
    const manifest = join(process.cwd(), "bin/worker/dotnet/stage-manifest.json");
    if (existsSync(manifest)) runtime = JSON.parse(readFileSync(manifest, "utf8")).runtime ?? null;
  }
  if (!allowFile && runtime) {
    const dataDir = join(dirname(fileURLToPath(import.meta.url)), "data");
    const testedFile = join(dataDir, "tested-runtimes.json");
    const tested = existsSync(testedFile) ? JSON.parse(readFileSync(testedFile, "utf8")).tested : [];
    const cls = classifyRuntime(runtime, tested);
    let listVersion = cls.baseline;
    if (cls.status === "untested-major-minor") {
      if (!allowUntested) {
        console.error(`cfw-scan: error CFW2008: runtime ${runtime} is not in the tested list (${tested.join(", ")}); there is no reviewed allow list for it (set CloudflareAllowUntestedRuntime=true to scan against the nearest tested list)`);
        return 1;
      }
      listVersion = nearestTested(runtime, tested);
      warnOnCountMismatch = true;
      console.log(`cfw-scan: warning CFW2008: runtime ${runtime} is untested; using the allow list of ${listVersion}, count mismatches are warnings`);
    }
    const candidate = join(dataDir, `scan-allow.${listVersion}.json`);
    if (listVersion && existsSync(candidate)) allowFile = candidate;
    else console.error(`cfw-scan: error CFW2004: no reviewed allow list for runtime ${runtime} (${candidate}); every finding counts`);
  }
  if (allowFile) allowEntries.push(...JSON.parse(readFileSync(allowFile, "utf8")).filter((e) => e.file));
  if (paths.length === 0) {
    console.error("usage: cfw-scan <dir-or-file>... [--json] [--allow rule,rule] [--allow-file f] [--runtime v]");
    return 2;
  }
  for (const a of allowEntries) {
    if (!Number.isInteger(a.count) || a.count < 0) {
      console.error(`cfw-scan: allow entry for ${a.file} [${a.rule}] needs an integer "count" >= 0 (pinned number of reviewed sites)`);
      return 2;
    }
  }
  const hookFindings = testHookFindings(paths);
  const scanned = scanPaths(paths, { allow, allowEntries });
  const { files, accepted } = scanned;
  // Under the untested-runtime override a changed count of a reviewed site is a warning; a site that matches no entry stays an error.
  const countWarnings = warnOnCountMismatch ? scanned.findings.filter((f) => f.rule === "allow-list-count") : [];
  const findings = warnOnCountMismatch ? scanned.findings.filter((f) => f.rule !== "allow-list-count") : scanned.findings;
  if (json) console.log(JSON.stringify({ runtime, files, findings, hookFindings, countWarnings, accepted }, null, 2));
  else {
    for (const x of countWarnings) console.log(`${x.file}(${x.line},${x.col}): warning CFW2004: [${x.rule}] ${x.snippet}`);
    for (const x of findings) console.error(`${x.file}(${x.line},${x.col}): error CFW2004: [${x.rule}] ${x.snippet}`);
    for (const x of hookFindings) console.error(`${x.file}(${x.line},${x.col}): error CFW2014: ${x.snippet}`);
    console.log(`cfw-scan: runtime ${runtime ?? "(none)"}: ${files} file(s) scanned, ${findings.length} finding(s), ${countWarnings.length} count warning(s), ${accepted.length} accepted (reviewed)`);
  }
  return findings.length === 0 && hookFindings.length === 0 ? 0 : 1;
}

import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
// Run main() when executed directly, including through the npm bin symlink (argv[1] is the symlink, import.meta.url the real file).
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exit(main(process.argv.slice(2)));
