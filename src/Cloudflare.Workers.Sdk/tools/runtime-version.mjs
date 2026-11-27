// @ts-check
// Runtime-pack version policy shared by cfw-stage (patch counts), cfw-scan (allow list) and the tests. Self-contained: publish copies it
// to bin/worker.reports/tools/ next to cfw-scan.mjs.

/**
 * Classifies a runtime-pack version against the tested list (S11 §10).
 *  - tested: the exact version has its own row.
 *  - untested-servicing: same major.minor as a tested version; the newest tested row of that major.minor is the baseline.
 *  - untested-major-minor: no tested version with this major.minor; there is no row of its own.
 * @param {string} version
 * @param {string[]} tested
 */
export function classifyRuntime(version, tested) {
  if (tested.includes(version)) return { status: "tested", baseline: version };
  const majorMinor = (/** @type {string} */ v) => v.split(".").slice(0, 2).join(".");
  const sameLine = tested.filter((t) => majorMinor(t) === majorMinor(version));
  if (sameLine.length) {
    const patch = (/** @type {string} */ v) => Number(v.split(".")[2]);
    return { status: "untested-servicing", baseline: sameLine.sort((a, b) => patch(a) - patch(b)).at(-1) ?? null };
  }
  return { status: "untested-major-minor", baseline: null };
}

/**
 * The tested version whose rows stand in for an untested major.minor (only with CloudflareAllowUntestedRuntime): the newest tested version
 * of the same major, else the newest tested version overall.
 * @param {string} version
 * @param {string[]} tested
 */
export function nearestTested(version, tested) {
  const key = (/** @type {string} */ v) => v.split(".").map(Number);
  const cmp = (/** @type {string} */ a, /** @type {string} */ b) => {
    const x = key(a);
    const y = key(b);
    for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  };
  const sorted = [...tested].sort(cmp);
  const sameMajor = sorted.filter((t) => t.split(".")[0] === version.split(".")[0]);
  return (sameMajor.length ? sameMajor : sorted).at(-1) ?? null;
}
