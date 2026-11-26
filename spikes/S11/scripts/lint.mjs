// Capture lint for loader patches: a replacement may only contain minified-looking (1-2 character) identifiers that come from
// capture groups (`$1`...). Anything else is a hard-coded minifier choice that survives a rename silently (S11: S1's P2 hard-codes
// `o`, `n`, `e`; on .NET 10 its pattern still matches once, the replacement calls `.arrayBuffer()` on the wrong variable).
// The check is static and version-independent: it needs no runtime pack and no run.
const SHORT_OK = new Set(["if", "in", "of", "do"]); // 2-letter JS keywords

/** Hard-coded short identifiers in a replacement string (string literals and `$n` capture references are ignored). */
export function hardCodedShortIdentifiers(replacement) {
  const t = replacement
    .replace(/\$(\d+|&|`|')/g, " ")
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
  const ids = [...t.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)].map((m) => m[0]);
  return [...new Set(ids.filter((n) => n.length <= 2 && !SHORT_OK.has(n)))];
}

/** @returns {{id: string, file: string, status: "pass"|"FAIL", hardCoded: string[]}[]} */
export function lintPatches(patches) {
  return patches.map((p) => {
    const hardCoded = hardCodedShortIdentifiers(p.replacement);
    return { id: p.id, file: p.file, status: hardCoded.length ? "FAIL" : "pass", hardCoded };
  });
}
