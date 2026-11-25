// The measurement matrix: option x payload x direction. `na` records why a cell does not apply.
export const PAYLOADS = ["small", "d1", "step", "raw"];
export const OPTIONS = ["a", "b", "c", "d", "cbytes"];
export const DIRS = ["de", "ser"];

export const OPTION_LABEL = {
  a: "(a) STJ source-gen",
  b: "(b) Utf8JsonReader/Writer",
  c: "(c) JS parse + typed handoff",
  d: "(d) custom MiniJson",
  cbytes: "(c-bytes) opaque bytes crossing only",
  none: "empty loop",
};

/** Reason a cell is not applicable, or null. */
export function notApplicable(opt, p, dir) {
  if (opt === "a" && p === "raw" && dir === "ser") return "STJ source-gen has no mapping from POCO rows to JSON arrays without a custom converter (which would itself be Utf8JsonWriter code, option b)";
  return null;
}

export function allCases() {
  const out = [];
  for (const p of PAYLOADS) for (const dir of DIRS) for (const opt of OPTIONS) out.push({ p, dir, opt, na: notApplicable(opt, p, dir) });
  return out;
}

/** Iterations for the local memory run, per payload (enough for several GCs; small enough to finish quickly). */
export const LOCAL_N = { ...{ small: 3000, d1: 100, raw: 100, step: 6 }, ...JSON.parse(process.env.S9_LOCAL_N ?? "{}") };
