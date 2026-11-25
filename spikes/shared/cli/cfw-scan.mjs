#!/usr/bin/env node
// cfw-scan: scan built Worker output for runtime-codegen constructs that workerd forbids
// (US-RT-01, DEC-50). Text-based and deliberately conservative: it reports every textual
// match with file:line:col and a snippet so a human (or a patch step) can judge it.
//
// Usage: cfw-scan <dir-or-file>... [--json] [--allow <ruleId>[,<ruleId>...]]
// Exit code: 0 = no findings, 1 = findings, 2 = usage error.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname, relative } from "node:path";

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
  { id: "dynamic-import-nonliteral", re: /(?<![\w$.])import\s*\(\s*(?:\/\*[^*]*(?:\*(?!\/)[^*]*)*\*\/\s*)*(?!["'`\/])/g, desc: "dynamic import() with non-literal specifier" },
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

/** Heuristic: the match sits in a `//` or leading-`*` comment (emscripten glue is unminified; minified code has no such lines). */
function inLineComment(text, idx, lineStart) {
  const before = text.slice(lineStart, idx);
  return /^\s*(\/\/|\*|\/\*)/.test(before) || / \/\/ /.test(before);
}

/** Scan a JS source string; returns findings with 1-based line/col. */
export function scanSource(text) {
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
      if (inLineComment(text, m.index, lineStarts[line - 1])) continue;
      const snippet = text.slice(Math.max(0, m.index - 40), m.index + 80).replace(/\s+/g, " ");
      out.push({ rule: rule.id, desc: rule.desc, line, col, snippet });
    }
  }
  return out.sort((a, b) => a.line - b.line || a.col - b.col);
}

function main(argv) {
  const paths = [];
  let json = false;
  const allow = new Set();
  const allowEntries = []; // [{file, rule, contains, reason}] reviewed-and-accepted findings
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--allow") argv[++i]?.split(",").forEach((r) => allow.add(r));
    else if (argv[i] === "--allow-file") allowEntries.push(...JSON.parse(readFileSync(argv[++i], "utf8")));
    else paths.push(argv[i]);
  }
  if (paths.length === 0) {
    console.error("usage: cfw-scan <dir-or-file>... [--json] [--allow rule,rule]");
    return 2;
  }
  const findings = [];
  const accepted = [];
  let files = 0;
  for (const root of paths) {
    for (const f of walk(root)) {
      if (!SCAN_EXT.has(extname(f))) continue;
      files++;
      const text = readFileSync(f, "utf8");
      for (const x of scanSource(text)) {
        if (allow.has(x.rule)) continue;
        const rel = relative(process.cwd(), f);
        const hit = allowEntries.find((a) => a.rule === x.rule && rel.endsWith(a.file) && x.snippet.includes(a.contains));
        if (hit) accepted.push({ file: rel, ...x, reason: hit.reason });
        else findings.push({ file: rel, ...x });
      }
    }
  }
  if (json) console.log(JSON.stringify({ files, findings, accepted }, null, 2));
  else {
    for (const x of findings) console.log(`${x.file}:${x.line}:${x.col}  [${x.rule}]  ${x.snippet}`);
    for (const x of accepted) console.log(`ACCEPTED ${x.file}:${x.line}:${x.col}  [${x.rule}]  ${x.reason}`);
    console.log(`cfw-scan: ${files} file(s) scanned, ${findings.length} finding(s), ${accepted.length} accepted (reviewed)`);
  }
  return findings.length === 0 ? 0 : 1;
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
