// How different are the runtime JS files between versions? Reports size, byte identity, and whether the files are identical after
// normalising short (minified) identifiers, which separates "pure minifier renames" from real code changes.
//   node scripts/diff-metrics.mjs   (writes results/diff-metrics.json)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATCHED_FILES } from "../../S1/scripts/patches.mjs";
import { ROOT, sanitize, targets } from "./lib.mjs";

const T = Object.fromEntries(targets().filter((t) => !t.informational).map((t) => [t.id, t]));
const pairs = [["10.0.9 prebuilt glue", "10.0.14 prebuilt glue"], ["10.0.14 prebuilt glue", "11.0.0 prebuilt glue"], ["11.0.0 prebuilt glue", "11.0.0 relinked glue"]];
const SHORT_IDENT = /(?<![\w$.])[A-Za-z_$][A-Za-z0-9_$]?(?![\w$])/g; // 1-2 character identifiers (minifier output)
const KEYWORDS = new Set(["if", "in", "of", "do", "as", "is", "or"]);
// Servicing releases embed their git commit and (in dotnet.runtime.js) the version string; strip just those.
const stripBuildIds = (t) => t.replace(/gitHash:"[0-9a-f]{40}"/g, 'gitHash:"H"').replace(/^(var e=)"\d+\.\d+\.\d+"/m, '$1"V"');
const normalize = (t) => t.replace(SHORT_IDENT, (m) => (KEYWORDS.has(m) ? m : "_"));
const rows = [];
for (const [a, b] of pairs) {
  for (const f of PATCHED_FILES) {
    const A = readFileSync(T[a].files[f], "utf8"), B = readFileSync(T[b].files[f], "utf8");
    let diffPositions = null;
    if (A.length === B.length) { diffPositions = 0; for (let i = 0; i < A.length; i++) if (A[i] !== B[i]) diffPositions++; }
    const na = normalize(A), nb = normalize(B);
    rows.push({ from: a, to: b, file: f, bytesFrom: A.length, bytesTo: B.length, identical: A === B, identicalAfterStrippingGitHashAndVersion: stripBuildIds(A) === stripBuildIds(B), differingCharsWhenSameLength: diffPositions, identicalAfterShortIdentifierNormalisation: na === nb, normalisedLengthDelta: nb.length - na.length });
  }
}
writeFileSync(join(ROOT, "results/diff-metrics.json"), sanitize(JSON.stringify(rows, null, 2)) + "\n");
for (const r of rows) console.log(`${r.from} -> ${r.to} | ${r.file}: ${r.bytesFrom} -> ${r.bytesTo} B, identical=${r.identical}, identical after stripping gitHash/version=${r.identicalAfterStrippingGitHashAndVersion}, same-length diffs=${r.differingCharsWhenSameLength}, identical after short-identifier normalisation=${r.identicalAfterShortIdentifierNormalisation} (Δ ${r.normalisedLengthDelta})`);
