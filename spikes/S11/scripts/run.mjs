// S11 dry run: applies S1's DEC-64 patch set (P1-P6, B1; plus diagnostic P7/P8 and audit-only P9 for completeness), S10's
// scheduler-hook assertions (A1-A6) and the cfw-scan allow-list counts to the runtime-pack JS of every local
// browser-wasm version, then repeats the patch step with the version-tolerant set (scripts/adapted.mjs: EXACT counts per tested
// version, capture lint, post-conditions, the untested-version policy). Works on copies under out/<target>/; never modifies a
// pack. Local only: no deploys, no network.
//   node scripts/build-inputs.mjs      (once: publishes the B1 probe per version)
//   node scripts/run.mjs               (writes results/targets.json and prints the tables)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE_PATCHES, PATCHED_FILES, PRELUDES, applyPatch, countAssets, countMatches, extractBootConfig, B1_PATTERN, B1_REPLACEMENT } from "../../S1/scripts/patches.mjs";
import { ASSERTION_EXPECTED, EXPECTED, POSTCONDITIONS, TESTED, decide, patchesForVersion } from "./adapted.mjs";
import { ADAPTED_GLUE_ASSERTIONS } from "./assertions-adapted.mjs";
import { lintPatches } from "./lint.mjs";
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
// The shipped configuration (11.0.0 + relinked glue) is the reference for "old snippets".
const ref11 = readSet(T.find((t) => t.id === "11.0.0 relinked glue"));
const ref11Prebuilt = readSet(T.find((t) => t.id === "11.0.0 prebuilt glue"));

/** Dry-runs a patch list in stage order on copies; a patch is applied only if its count equals `expected` (null = no assertion, not applied). */
function dryRun(patches, raw, refForSnippets) {
  const patched = { ...raw };
  const rows = [];
  for (const n of PATCHED_FILES) {
    for (const p of patches.filter((x) => x.file === n)) {
      const actual = countMatches(patched[n], p.pattern);
      const ok = p.expected !== null && actual === p.expected;
      const row = { id: p.id, file: n, kind: p.kind, expected: p.expected, actual, status: ok ? "pass" : "FAIL", inDefaultStage: p.when(DEFAULT_OPTS) };
      if (!ok && ANCHORS[p.id]) {
        row.oldSnippet11 = refForSnippets[n] ? excerpt(refForSnippets[n], ANCHORS[p.id]) : null;
        row.newSnippet = excerpt(patched[n], ANCHORS[p.id]);
        row.anchorMatches = countMatches(patched[n], new RegExp(ANCHORS[p.id].source, "g"));
      }
      if (row.inDefaultStage && ok && actual > 0) patched[n] = applyPatch(patched[n], p).text; // apply only what matched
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

/** S10's A1-A4 as written; A5/A6 either as S10 wrote them or as the adapted (shape-tolerant) versions. */
function assertions(patched, adaptedGlue) {
  const base = s10.filter((a) => !(adaptedGlue && ADAPTED_GLUE_ASSERTIONS.some((g) => g.id === a.id)));
  const list = [...base.map((a) => ({ ...a })), ...(adaptedGlue ? ADAPTED_GLUE_ASSERTIONS.map((g) => ({ ...g, source: "spikes/S10/scripts/assert-runtime.mjs:26 (A5) and :28 (A6) (originals); adapted in spikes/S11/scripts/assertions-adapted.mjs" })) : [])].sort((a, b) => a.id.localeCompare(b.id));
  return list.map((a) => {
    const text = patched[a.file];
    const actual = text === undefined ? null : countMatches(text, new RegExp(a.pattern, "g"));
    return { id: a.id, file: a.file, expected: a.expected, actual, status: actual === a.expected ? "pass" : "FAIL", source: a.source };
  });
}

/** Exact count per tested version for A1-A9 (table in adapted.mjs); also guards against S10 changing an expectation unnoticed. */
function assertionTableCheck(version, rows) {
  const row = ASSERTION_EXPECTED[version];
  return row ? Object.fromEntries(rows.map((r) => [r.id.split("-")[0], row[r.id.split("-")[0]] === r.actual])) : null;
}

mkdirSync(join(ROOT, "results"), { recursive: true });
const all = [];
const rawByTarget = {};
for (const t of T) {
  const rec = { id: t.id, version: t.version, flavour: t.flavour, glue: t.glue, informational: t.informational, missing: [], provenance: {}, patches: [], b1: null, assertions: [], scan: {}, adapted: {} };
  const missing = Object.entries(t.files).filter(([, f]) => !existsSync(f));
  if (missing.length) { rec.missing = missing.map(([n]) => n); rec.note = "inputs missing; run `node scripts/build-inputs.mjs`"; all.push(rec); continue; }
  rec.files = Object.fromEntries(Object.entries(t.files).map(([n, f]) => [n, { bytes: readFileSync(f).length, sha: sha(f) }]));
  for (const [n, f] of Object.entries(t.packFiles ?? {})) rec.provenance[n] = existsSync(f) ? (sha(f) === sha(t.files[n]) ? "identical to the runtime pack file" : "DIFFERS from the pack file") : "pack file not found";
  const raw = readSet(t);
  rawByTarget[t.id] = raw;
  const ref = t.glue === "prebuilt" ? { ...ref11, "dotnet.native.js": ref11Prebuilt["dotnet.native.js"] } : ref11;

  // ---- original S1 patch set (exact counts as in S1: the expected values are 11.0.0's) ----
  const orig = dryRun(FILE_PATCHES, raw, ref);
  rec.patches = orig.rows;
  // POST-HOC diagnosis: this guard was written after the 500 was observed on 10.x (the first dry run printed P2 as a plain pass).
  // It is kept as documentation of the failure mode; the capture lint below is the check that does not need the observation.
  const p2 = orig.rows.find((r) => r.id === "P2-native-wasm-is-module");
  if (p2 && p2.status === "pass") {
    const respVar = /WebAssembly\.compileStreaming\((\w+)\)/.exec(raw["dotnet.js"])?.[1] ?? null;
    p2.postHocSemanticGuard = { addedAfterObservation: true, replacementAssumes: "o", responseVariableInThisRuntime: respVar, replacementWouldBeRight: respVar === "o" };
  }
  rec.assertions = assertions(orig.patched, false);
  rec.scan.raw = scanCopies(t.id, raw, "raw");
  rec.scan.patched = scanCopies(t.id, orig.patched, "patched");

  // ---- version-tolerant set: exact counts per tested version ----
  const adaptedPatches = patchesForVersion(t.version);
  const ad = dryRun(adaptedPatches, raw, ref);
  const post = POSTCONDITIONS.map((c) => ({ id: c.id, file: c.file, remaining: countMatches(ad.patched[c.file], new RegExp(c.forbidden.source, "g")) }));
  const origLint = lintPatches(FILE_PATCHES), adLint = lintPatches(adaptedPatches);
  const counts = Object.fromEntries(ad.rows.map((r) => [r.id, r.actual]));
  rec.adapted = {
    patches: ad.rows,
    postConditions: post.map((c) => ({ ...c, status: c.remaining === 0 ? "pass" : "FAIL" })),
    captureLint: { original: origLint.filter((l) => l.status === "FAIL").map((l) => ({ id: l.id, hardCoded: l.hardCoded })), adaptedFailures: adLint.filter((l) => l.status === "FAIL").map((l) => l.id), originalP2: origLint.find((l) => l.id === "P2-native-wasm-is-module"), adaptedP2: adLint.find((l) => l.id === "P2-native-wasm-is-module") },
    assertions: assertions(ad.patched, true),
    assertionsMatchExactTable: assertionTableCheck(t.version, assertions(ad.patched, true)),
    policy: decide({ version: t.version, counts, postConditionFailures: post.filter((c) => c.remaining !== 0).map((c) => c.id), lintFailures: adLint.filter((l) => l.status === "FAIL").map((l) => l.id) }),
    scanPatched: scanCopies(`${t.id} adapted`, ad.patched, "patched"),
    // Byte-identity with the original set's output on 11.0.0 (P2 names its buffer `cfwBuf` instead of `e`, so compare modulo that).
    identicalTo11Output: Object.fromEntries(PATCHED_FILES.map((n) => [n, t.version === "11.0.0" ? ad.patched[n].replaceAll("cfwBuf", "e") === orig.patched[n] : null])),
  };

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
        rec.b1 = { status: assets > 0 && leftover === 0 && imports.length >= 5 ? "pass" : "FAIL", imports: imports.length, assets, resourceKeys: keys, bootConfigLocation: "inlined into the SDK-generated _framework/dotnet.js between /*json-start*/ and /*json-end*/ (not a separate file)", generator: "SDK 11.0.100 (the only SDK installed; for 10.x it is SDK 11 + the 10.x runtime pack, NOT an SDK 10 output)" };
      } catch (e) { rec.b1 = { status: "FAIL", error: String(e.message) }; }
    }
  } else rec.b1 = { status: "n/a", note: "no SDK-generated config for this pack" };
  all.push(rec);
}

// ---- policy scenarios (what the SDK would do), incl. mutation test of the exact counts ----
const rec = (id) => all.find((r) => r.id === id);
const countsOf = (r) => Object.fromEntries(r.adapted.patches.map((x) => [x.id, x.actual]));
const postFails = (r) => r.adapted.postConditions.filter((c) => c.status !== "pass").map((c) => c.id);
const scenarios = [];
const scenario = (name, input) => scenarios.push({ name, ...decide(input) });
const r10 = rec("10.0.14 prebuilt glue"), r11 = rec("11.0.0 relinked glue"), r109 = rec("10.0.9 prebuilt glue");
scenario("10.0.14 on the tested list", { version: "10.0.14", counts: countsOf(r10), postConditionFailures: postFails(r10), lintFailures: [] });
scenario("10.0.14 treated as an UNTESTED servicing release (tested list = 10.0.9, 11.0.0)", { version: "10.0.14", counts: countsOf(r10), postConditionFailures: postFails(r10), lintFailures: [], tested: ["10.0.9", "11.0.0"] });
scenario("11.0.0 treated as an UNTESTED major.minor (tested list = 10.0.x only)", { version: "11.0.0", counts: countsOf(r11), postConditionFailures: postFails(r11), lintFailures: [], tested: ["10.0.9", "10.0.14"] });
scenario("same, with CloudflareAllowUntestedRuntime=true", { version: "11.0.0", counts: countsOf(r11), postConditionFailures: postFails(r11), lintFailures: [], tested: ["10.0.9", "10.0.14"], allowUntested: true });
scenario("hypothetical servicing release that changed the loader (10.0.14 counts judged against the 11.0.0 row)", { version: "11.0.0", counts: countsOf(r10), postConditionFailures: [], lintFailures: [] });
scenario("hypothetical servicing release whose patched output still contains a forbidden construct", { version: "10.0.14", counts: countsOf(r10), postConditionFailures: ["no literal Node import() in runtime"], lintFailures: [] });
scenario("S1's ORIGINAL patch table (capture lint)", { version: "11.0.0", counts: countsOf(r11), postConditionFailures: [], lintFailures: lintPatches(FILE_PATCHES).filter((l) => l.status === "FAIL").map((l) => l.id) });

// mutation test: every exact-count assertion can fail (append one extra site; the count must move and decide() must object)
const mutation = [];
for (const [version, id] of [["10.0.9", "10.0.9 prebuilt glue"], ["10.0.14", "10.0.14 prebuilt glue"], ["11.0.0", "11.0.0 relinked glue"]]) {
  const r = rec(id);
  const raw = rawByTarget[id];
  let detected = 0, total = 0;
  for (const p of patchesForVersion(version).filter((x) => x.when(DEFAULT_OPTS) || x.kind === "audit")) {
    // a sample of the construct: first match of the pattern in any target's raw file
    let sample = null;
    for (const rr of Object.values(rawByTarget)) {
      const text = rr[p.file];
      const re = p.pattern instanceof RegExp ? new RegExp(p.pattern.source, p.pattern.flags.replace("g", "")) : null;
      const m = re ? re.exec(text) : text.includes(p.pattern) ? [p.pattern] : null;
      if (m) { sample = m[0]; break; }
    }
    if (!sample) continue;
    total++;
    const mutated = { ...raw, [p.file]: raw[p.file] + "\n" + sample };
    const counts = { ...countsOf(r), [p.id]: countMatches(mutated[p.file], p.pattern) };
    const d = decide({ version, counts, postConditionFailures: [], lintFailures: [] });
    if (d.action === "fail" && d.reasons.join(" ").includes(p.id)) detected++;
  }
  mutation.push({ version, assertionsMutated: total, detectedByExactCount: detected });
}

// negative controls for the adapted (A5/A6 shape-tolerant): a changed glue (keepalive call removed / export renamed) must fail them
const glueMutation = [];
const s10Glue = Object.fromEntries(s10.filter((a) => /^A[789]-/.test(a.id)).map((a) => [a.id.split("-")[0], a])); // A7-A9 exactly as S10 wrote them
for (const id of ["11.0.0 relinked glue", "11.0.0 prebuilt glue", "10.0.14 prebuilt glue"]) {
  const glue = rawByTarget[id]["dotnet.native.js"];
  const a6Mut = glue.replace("runtimeKeepalivePush();", "noop();");
  const a5Mut = glue.replace(/Module\[['"]safeSetTimeout['"]\]/, "Module.renamed");
  const count = (g, a) => countMatches(g, new RegExp(a.pattern, "g"));
  const [a5, a6] = ["A5-module-export", "A6-safeSetTimeout-body"].map((i) => ADAPTED_GLUE_ASSERTIONS.find((a) => a.id === i));
  const row = { target: id, a5OnOriginal: count(glue, a5), a5OnMutated: count(a5Mut, a5), a6OnOriginal: count(glue, a6), a6OnMutated: count(a6Mut, a6) };
  for (const [k, a] of Object.entries(s10Glue)) {
    const name = { A7: "runtimeKeepalivePush", A8: "runtimeKeepalivePop", A9: "maybeExit" }[k];
    const mutated = glue.replace(new RegExp(`Module\\[['"]${name}['"]\\]`), "Module.renamed");
    row[`${k.toLowerCase()}OnOriginal`] = count(glue, a);
    row[`${k.toLowerCase()}OnMutated`] = count(mutated, a);
  }
  glueMutation.push(row);
}

writeFileSync(join(ROOT, "results/targets.json"), sanitize(JSON.stringify({ tested: TESTED, expectedCounts: EXPECTED, targets: all, policyScenarios: scenarios, mutationTest: mutation, adaptedGlueAssertionMutation: glueMutation }, null, 2)) + "\n");

// ---- console tables ----
const short = (id) => id.replace("-diag", "").split("-")[0] + (id.includes("runtime") && id.startsWith("P9") ? "r" : "");
const cell = (r) => `${r.status === "pass" ? "ok" : "FAIL"} ${r.actual}/${r.expected}`;
for (const r of all) {
  if (r.missing.length) { console.log(`\n== ${r.id}: MISSING ${r.missing}`); continue; }
  console.log(`\n== ${r.id}${r.informational ? " (informational)" : ""}`);
  console.log(" original ", r.patches.map((x) => `${short(x.id)}:${cell(x)}`).join("  "));
  console.log(" adapted  ", r.adapted.patches.map((x) => `${short(x.id)}:${cell(x)}`).join("  "), "| post:", r.adapted.postConditions.map((c) => c.status).join(","));
  console.log(" lint     original FAIL:", r.adapted.captureLint.original.map((l) => `${short(l.id)}[${l.hardCoded}]`).join(" "), "| adapted FAIL:", r.adapted.captureLint.adaptedFailures.join(",") || "none");
  console.log(" B1       ", r.b1.status, r.b1.assets ?? "", "assets");
  console.log(" A1-A9    ", r.assertions.map((x) => `${x.id.split("-")[0]}:${x.actual === null ? "n/a" : cell(x)}`).join("  "), "| adapted (A5/A6 shape-tolerant):", r.adapted.assertions.map((x) => `${x.id.split("-")[0]}:${x.status}`).join(" "));
  console.log(" policy   ", `${r.adapted.policy.status} -> ${r.adapted.policy.action}${r.adapted.policy.diagnostic ? " " + r.adapted.policy.diagnostic : ""}`);
  console.log(` scan     raw ${r.scan.raw.findingsNoAllowList} | patched ${r.scan.patched.findingsNoAllowList} (allow-list: ${r.scan.patched.withS1AllowList.accepted} accepted, ${r.scan.patched.withS1AllowList.unaccountedFindings} unaccounted, ${r.scan.patched.withS1AllowList.countMismatches.length} count mismatches) | adapted-patched ${r.adapted.scanPatched.findingsNoAllowList} (${r.adapted.scanPatched.withS1AllowList.unaccountedFindings} unaccounted, ${r.adapted.scanPatched.withS1AllowList.countMismatches.length} count mismatches)`);
}
console.log("\n== policy scenarios");
for (const s of scenarios) console.log(` ${s.action.padEnd(20)} ${(s.diagnostic ?? "-").padEnd(18)} ${s.name} | ${s.reasons.join(" ; ").slice(0, 150)}`);
console.log("\n== mutation test (one extra site appended per patch)", JSON.stringify(mutation));
console.log("== A5-A9 negative controls", JSON.stringify(glueMutation));
