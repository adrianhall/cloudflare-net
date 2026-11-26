// S11 dry run: applies S1's DEC-64 patch set (P1-P6, B1; plus diagnostic P7/P8 and audit-only P9 for completeness), S10's
// scheduler-hook assertions (A1-A6) and the cfw-scan allow-list counts to the runtime-pack JS of every local
// browser-wasm version, then repeats the patch step with the version-tolerant set (scripts/adapted.mjs).
// Works on copies under out/<target>/; never modifies a pack. Local only: no deploys, no network.
//   node scripts/build-inputs.mjs      (once: publishes the B1 probe per version)
//   node scripts/run.mjs               (writes results/targets.json and prints the tables)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE_PATCHES, PATCHED_FILES, PRELUDES, applyPatch, countAssets, countMatches, countOk, extractBootConfig, B1_PATTERN, B1_REPLACEMENT } from "../../S1/scripts/patches.mjs";
import { FILE_PATCHES as ADAPTED, POSTCONDITIONS } from "./adapted.mjs";
import { scanPaths } from "../../shared/cli/cfw-scan.mjs";
import { ROOT, REPO, excerpt, loadS10Assertions, sanitize, sha, targets } from "./lib.mjs";

// Where each patch's target code lives, for failure excerpts (what the patch is trying to match).
const ANCHORS = {
  "P1-probe-validate": /new WebAssembly\.Module\(Uint8Array\.from\(atob\(/,
  "P2-native-wasm-is-module": /compileStreaming/,
  "P5-loader-node-imports": /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/,
  "P7-diag-loader-env": /=!\w+&&!\w+[,;]/,
  "P9-audit-import": /import\(\/\*! webpackIgnore: true \*\/[A-Za-z_$]/,
  "P3-runtime-new-Function": /new Function\(/,
  "P4-jiterpreter-new-Module": /new WebAssembly\.Module\(/,
  "P9-audit-import-runtime": /import\(\/\*! webpackIgnore: true \*\/[A-Za-z_$]/,
  "P5b-runtime-node-imports": /import\(\/\*! webpackIgnore: true \*\/"(process|fs|url|module)"\)/,
  "P6-native-node-module": /import\(['"](node:)?module['"]\)/,
  "P8-diag-emscripten-env": /ENVIRONMENT_IS_SHELL\s*=/,
};
const DEFAULT_OPTS = { keepNodeImports: false, rawRuntime: false, audit: false };
const allowEntries = JSON.parse(readFileSync(join(REPO, "spikes/S1/cfw-scan.allow.json"), "utf8")).filter((e) => e.file.startsWith("dotnet/"));
const s10 = loadS10Assertions();
const T = targets();
const readSet = (t) => Object.fromEntries(PATCHED_FILES.map((n) => [n, existsSync(t.files[n]) ? readFileSync(t.files[n], "utf8") : null]));
// The shipped configuration (11.0.0 + relinked glue) is the reference for "old snippets" and for byte-identity of adapted output.
const ref11 = readSet(T.find((t) => t.id === "11.0.0 relinked glue"));
const ref11Prebuilt = readSet(T.find((t) => t.id === "11.0.0 prebuilt glue"));

/** Dry-runs a patch list in stage order on copies; applies only patches whose count is acceptable. */
function dryRun(patches, raw, refForSnippets) {
  const patched = { ...raw };
  const rows = [];
  for (const n of PATCHED_FILES) {
    for (const p of patches.filter((x) => x.file === n)) {
      const actual = countMatches(patched[n], p.pattern);
      const ok = countOk(actual, p.expected);
      const row = { id: p.id, file: n, kind: p.kind, expected: p.expected, actual, status: ok ? "pass" : "FAIL", inDefaultStage: p.when(DEFAULT_OPTS) };
      if (!ok && ANCHORS[p.id]) {
        row.oldSnippet11 = refForSnippets[n] ? excerpt(refForSnippets[n], ANCHORS[p.id]) : null;
        row.newSnippet = excerpt(patched[n], ANCHORS[p.id]);
        row.anchorMatches = countMatches(patched[n], new RegExp(ANCHORS[p.id].source, "g"));
      }
      if (row.inDefaultStage && ok && actual > 0) patched[n] = applyPatch(patched[n], p).text;
      rows.push(row);
    }
  }
  return { rows, patched };
}

/** Writes raw/patched copies under out/ and runs cfw-scan without and with S1's pinned allow list. */
function scanCopies(tag, files, kind) {
  const dir = join(ROOT, "out", tag.replace(/[^\w.]+/g, "_"), kind, "dotnet");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const n of PATCHED_FILES) writeFileSync(join(dir, n), (kind === "raw" ? "" : PRELUDES[n]) + files[n]);
  const noAllow = scanPaths([dir]);
  const byRule = {};
  for (const f of noAllow.findings) { const k = `${f.file.split("/").pop()} ${f.rule}`; byRule[k] = (byRule[k] ?? 0) + 1; }
  const withAllow = scanPaths([dir], { allowEntries, cwd: join(dir, "..") });
  return { findingsNoAllowList: noAllow.findings.length, byRule, withS1AllowList: { findings: withAllow.findings.length, accepted: withAllow.accepted.length, countMismatches: withAllow.findings.filter((f) => f.rule === "allow-list-count").map((f) => f.snippet), unaccountedFindings: withAllow.findings.filter((f) => f.rule !== "allow-list-count").length } };
}

function assertions(patched) {
  return s10.map((a) => {
    const text = patched[a.file];
    const actual = text === undefined ? null : countMatches(text, new RegExp(a.pattern, "g"));
    return { id: a.id, file: a.file, expected: a.expected, actual, status: actual === a.expected ? "pass" : "FAIL", source: a.source };
  });
}

mkdirSync(join(ROOT, "results"), { recursive: true });
const all = [];
for (const t of T) {
  const rec = { id: t.id, version: t.version, flavour: t.flavour, glue: t.glue, informational: t.informational, missing: [], provenance: {}, patches: [], b1: null, assertions: [], scan: {}, adapted: {} };
  const missing = Object.entries(t.files).filter(([, f]) => !existsSync(f));
  if (missing.length) { rec.missing = missing.map(([n]) => n); rec.note = "inputs missing; run `node scripts/build-inputs.mjs`"; all.push(rec); continue; }
  rec.files = Object.fromEntries(Object.entries(t.files).map(([n, f]) => [n, { bytes: readFileSync(f).length, sha: sha(f) }]));
  for (const [n, f] of Object.entries(t.packFiles ?? {})) rec.provenance[n] = existsSync(f) ? (sha(f) === sha(t.files[n]) ? "identical to the runtime pack file" : "DIFFERS from the pack file") : "pack file not found";
  const raw = readSet(t);
  const ref = t.glue === "prebuilt" ? { ...ref11, "dotnet.native.js": ref11Prebuilt["dotnet.native.js"] } : ref11;

  // ---- original S1 patch set ----
  const orig = dryRun(FILE_PATCHES, raw, ref);
  rec.patches = orig.rows;
  // P2 silent-break check: its replacement hard-codes the response variable `o`; is that the variable compileStreaming() gets?
  const p2 = orig.rows.find((r) => r.id === "P2-native-wasm-is-module");
  if (p2 && p2.status === "pass") {
    const respVar = /WebAssembly\.compileStreaming\((\w+)\)/.exec(raw["dotnet.js"])?.[1] ?? null;
    p2.semanticGuard = { replacementAssumes: "o", responseVariableInThisRuntime: respVar, ok: respVar === "o" };
    if (!p2.semanticGuard.ok) p2.status = "SILENT-BREAK (count ok, replacement wrong)";
  }
  rec.assertions = assertions(orig.patched);
  rec.scan.raw = scanCopies(t.id, raw, "raw");
  rec.scan.patched = scanCopies(t.id, orig.patched, "patched");

  // ---- version-tolerant set ----
  const ad = dryRun(ADAPTED, raw, ref);
  const post = POSTCONDITIONS.map((c) => ({ id: c.id, file: c.file, remaining: countMatches(ad.patched[c.file], new RegExp(c.forbidden.source, "g")) }));
  rec.adapted = {
    patches: ad.rows.map((r) => ({ ...r, adapted: ADAPTED.find((p) => p.id === r.id)?.adapted })),
    postConditions: post.map((c) => ({ ...c, status: c.remaining === 0 ? "pass" : "FAIL" })),
    assertions: assertions(ad.patched),
    scanPatched: scanCopies(`${t.id} adapted`, ad.patched, "patched"),
    // Byte-identity with the original set's output on 11.0.0 (P2 names its buffer `cfwBuf` instead of `e`, so compare modulo that).
    identicalTo11Output: Object.fromEntries(PATCHED_FILES.map((n) => [n, t.version === "11.0.0" ? ad.patched[n].replaceAll("cfwBuf", "e") === orig.patched[n] : null])),
  };
  // stash for the S10 / B1 steps below
  t._orig = orig; t._ad = ad;

  // ---- B1 on the SDK-generated dotnet.js ----
  if (t.b1) {
    if (!existsSync(t.b1)) rec.b1 = { status: "no input", note: "run scripts/build-inputs.mjs" };
    else {
      const gen = readFileSync(t.b1, "utf8");
      try {
        const { imports, json } = extractBootConfig(gen);
        const assets = countAssets(json);
        const after = json.replace(new RegExp(B1_PATTERN.source, "g"), B1_REPLACEMENT);
        const leftover = countMatches(after, /"resolvedUrl": (\w+)/g);
        const keys = [...json.matchAll(/^\s{4}"(\w+)": \[/gm)].map((m) => m[1]);
        const hasMarkers = { json: gen.includes("/*json-start*/"), imports: imports.length };
        rec.b1 = { status: assets > 0 && leftover === 0 && imports.length >= 5 ? "pass" : "FAIL", imports: imports.length, assets, resourceKeys: keys, bootConfigLocation: "inlined into the SDK-generated _framework/dotnet.js between /*json-start*/ and /*json-end*/ (not a separate file)", markers: hasMarkers, generator: "SDK 11.0.100 (the only SDK installed; for 10.x it is SDK 11 + the 10.x runtime pack)" };
      } catch (e) { rec.b1 = { status: "FAIL", error: String(e.message) }; }
    }
  } else rec.b1 = { status: "n/a", note: "no SDK-generated config for this pack" };
  all.push(rec);
}

writeFileSync(join(ROOT, "results/targets.json"), sanitize(JSON.stringify(all, null, 2)) + "\n");

// ---- console tables ----
const short = (id) => id.replace("-diag", "").split("-")[0] + (id.includes("runtime") && id.startsWith("P9") ? "r" : "");
const cell = (r) => (r.status === "pass" ? `ok ${r.actual}/${Array.isArray(r.expected) ? r.expected.join("-") : r.expected}` : `${r.status.startsWith("SILENT") ? "SILENT" : "FAIL"} ${r.actual}/${Array.isArray(r.expected) ? r.expected.join("-") : r.expected}`);
for (const r of all) {
  if (r.missing.length) { console.log(`\n== ${r.id}: MISSING ${r.missing}`); continue; }
  console.log(`\n== ${r.id}${r.informational ? " (informational)" : ""}`);
  console.log(" original ", r.patches.map((x) => `${short(x.id)}:${cell(x)}`).join("  "));
  console.log(" adapted  ", r.adapted.patches.map((x) => `${short(x.id)}:${cell(x)}`).join("  "), "| post:", r.adapted.postConditions.map((c) => c.status).join(","));
  console.log(" B1       ", r.b1.status, r.b1.assets ?? "", "assets");
  console.log(" A1-A6    ", r.assertions.map((x) => `${x.id.split("-")[0]}:${x.actual === null ? "n/a" : cell(x)}`).join("  "), "| adapted:", r.adapted.assertions.map((x) => x.status).join(","));
  console.log(` scan     raw ${r.scan.raw.findingsNoAllowList} | patched ${r.scan.patched.findingsNoAllowList} (allow-list: ${r.scan.patched.withS1AllowList.accepted} accepted, ${r.scan.patched.withS1AllowList.unaccountedFindings} unaccounted, ${r.scan.patched.withS1AllowList.countMismatches.length} count mismatches) | adapted-patched ${r.adapted.scanPatched.findingsNoAllowList} (${r.adapted.scanPatched.withS1AllowList.unaccountedFindings} unaccounted, ${r.adapted.scanPatched.withS1AllowList.countMismatches.length} count mismatches)`);
}
