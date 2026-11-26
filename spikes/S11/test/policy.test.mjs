import { test } from "node:test";
import assert from "node:assert/strict";
import { FILE_PATCHES as ORIGINAL } from "../../S1/scripts/patches.mjs";
import { EXPECTED, classifyRuntime, decide, patchesForVersion } from "../scripts/adapted.mjs";
import { hardCodedShortIdentifiers, lintPatches } from "../scripts/lint.mjs";

test("capture lint flags S1's original P2 and P3 (hard-coded minified names) and nothing else", () => {
  const failing = lintPatches(ORIGINAL).filter((l) => l.status === "FAIL").map((l) => l.id);
  assert.deepEqual(failing, ["P2-native-wasm-is-module", "P3-runtime-new-Function"]);
  assert.deepEqual(hardCodedShortIdentifiers(ORIGINAL.find((p) => p.id.startsWith("P2")).replacement).sort(), ["e", "n", "o"]);
});

test("capture lint passes every adapted patch, for every tested version", () => {
  for (const v of Object.keys(EXPECTED)) {
    assert.deepEqual(lintPatches(patchesForVersion(v)).filter((l) => l.status === "FAIL"), []);
  }
});

test("lint ignores string literals, capture references and long names", () => {
  assert.deepEqual(hardCodedShortIdentifiers('cfwNoNode("$1"); throw new Error("a b c"); globalThis.__x=$2'), []);
  assert.deepEqual(hardCodedShortIdentifiers("x.y(a,$1)"), ["x", "a"]); // `y` is a property name
});

test("untested-version classification", () => {
  assert.equal(classifyRuntime("10.0.14").status, "tested");
  assert.deepEqual(classifyRuntime("10.0.20"), { status: "untested-servicing", baseline: "10.0.14" });
  assert.equal(classifyRuntime("12.0.0").status, "untested-major-minor");
});

test("policy: servicing proceeds with a warning only when the counts equal the baseline row", () => {
  const counts = { ...EXPECTED["10.0.14"] };
  const ok = decide({ version: "10.0.20", counts, postConditionFailures: [], lintFailures: [] });
  assert.equal(ok.action, "proceed-with-warning");
  assert.equal(ok.diagnostic, "CFW2008 (warning)");
  const bad = decide({ version: "10.0.20", counts: { ...counts, "P5-loader-node-imports": 2 }, postConditionFailures: [], lintFailures: [] });
  assert.equal(bad.action, "fail");
  assert.equal(bad.diagnostic, "CFW2011");
});

test("policy: untested major.minor fails with CFW2008 unless overridden; post-conditions stay fatal under the override", () => {
  const input = { version: "12.0.0", counts: {}, postConditionFailures: [], lintFailures: [] };
  assert.deepEqual([decide(input).action, decide(input).diagnostic], ["fail", "CFW2008 (error)"]);
  assert.equal(decide({ ...input, allowUntested: true }).action, "proceed-with-warning");
  const withPost = decide({ ...input, allowUntested: true, postConditionFailures: ["no literal Node import() in runtime"] });
  assert.deepEqual([withPost.action, withPost.diagnostic], ["fail", "CFW2011"]);
});
