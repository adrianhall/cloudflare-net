// The untested-runtime policy end to end (CFW2008, spec §9.1): the scan's allow list resolves through the same baseline as the patch counts.
//  - untested servicing release: the newest tested row of its major.minor; a changed count is an error;
//  - untested major.minor: an error unless CloudflareAllowUntestedRuntime; then the nearest tested list, count mismatches are warnings
//    and new unreviewed findings stay CFW2004 errors.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { hostDir, mutatedPublish, publishDir, tool, toolsDir } from "./support.mjs";

const stageModule = await tool("cfw-stage.mjs");
const runtimeVersion = await tool("runtime-version.mjs");

/** Stages the real publish output labelled as `version`, optionally appends text to a staged file, scans with the given flags. */
function stageAndScan(version, { allowUntested = false, append = /** @type {[string, string] | null} */ (null) } = {}) {
  const m = mutatedPublish(() => {});
  try {
    const staged = stageModule.stage({ publishDir: m.publishDir, out: m.out, runtimeVersion: version, hostDir, allowUntested });
    assert.deepEqual(staged.errors, [], "staging itself must succeed for this test");
    if (append) appendFileSync(join(m.out, append[0]), append[1]);
    const r = spawnSync("node", [join(toolsDir, "cfw-scan.mjs"), m.out, "--runtime", version, ...(allowUntested ? ["--allow-untested"] : [])], { encoding: "utf8", timeout: 60000 });
    return { status: r.status, out: r.stdout, err: r.stderr };
  } finally {
    m.remove();
  }
}

const extraSite = ["dotnet/dotnet.native.js", "\nWebAssembly.instantiate(binary, imports);\n"];
const newEval = ["dotnet/dotnet.runtime.js", "\neval('1');\n"];

describe("untested servicing release (11.0.3 of the tested 11.0)", { skip: !publishDir }, () => {
  test("the baseline's allow list applies and the scan is clean", () => {
    const r = stageAndScan("11.0.3");
    assert.equal(r.status, 0, r.err + r.out);
    assert.match(r.out, /0 finding\(s\)/);
  });

  test("a changed count of a reviewed site is an error", () => {
    const r = stageAndScan("11.0.3", { append: /** @type {[string, string]} */ (extraSite) });
    assert.equal(r.status, 1);
    assert.match(r.err, /error CFW2004: \[allow-list-count\]/);
  });

  test("a new unreviewed finding is an error", () => {
    const r = stageAndScan("11.0.3", { append: /** @type {[string, string]} */ (newEval) });
    assert.equal(r.status, 1);
    assert.match(r.err, /error CFW2004: \[eval\]/);
  });
});

describe("untested major.minor (12.0.0)", { skip: !publishDir }, () => {
  test("without the override the scan refuses: CFW2008", () => {
    const m = mutatedPublish(() => {});
    try {
      // Staging with the override only to get a folder to scan; the scan itself runs without it.
      stageModule.stage({ publishDir: m.publishDir, out: m.out, runtimeVersion: "12.0.0", hostDir, allowUntested: true });
      const r = spawnSync("node", [join(toolsDir, "cfw-scan.mjs"), m.out, "--runtime", "12.0.0"], { encoding: "utf8", timeout: 60000 });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /error CFW2008/);
    } finally {
      m.remove();
    }
  });

  test("with the override the nearest tested list applies, with a CFW2008 warning", () => {
    const r = stageAndScan("12.0.0", { allowUntested: true });
    assert.equal(r.status, 0, r.err + r.out);
    assert.match(r.out, /warning CFW2008: runtime 12\.0\.0 is untested; using the allow list of 11\.0\.0/);
  });

  test("with the override a count mismatch is only a warning", () => {
    const r = stageAndScan("12.0.0", { allowUntested: true, append: /** @type {[string, string]} */ (extraSite) });
    assert.equal(r.status, 0, r.err + r.out);
    assert.match(r.out, /warning CFW2004: \[allow-list-count\]/);
  });

  test("with the override a new unreviewed finding is still a CFW2004 error", () => {
    const r = stageAndScan("12.0.0", { allowUntested: true, append: /** @type {[string, string]} */ (newEval) });
    assert.equal(r.status, 1);
    assert.match(r.err, /error CFW2004: \[eval\]/);
  });
});

describe("runtime-version policy", () => {
  test("classification and the nearest tested version", () => {
    assert.deepEqual(runtimeVersion.classifyRuntime("11.0.0", ["11.0.0"]), { status: "tested", baseline: "11.0.0" });
    assert.deepEqual(runtimeVersion.classifyRuntime("11.0.4", ["11.0.0", "11.0.2"]), { status: "untested-servicing", baseline: "11.0.2" });
    assert.equal(runtimeVersion.classifyRuntime("12.0.0", ["11.0.0"]).status, "untested-major-minor");
    assert.equal(runtimeVersion.nearestTested("12.0.0", ["11.0.0", "11.1.0"]), "11.1.0");
    assert.equal(runtimeVersion.nearestTested("11.2.0", ["10.0.9", "11.0.0"]), "11.0.0");
    assert.equal(runtimeVersion.nearestTested("9.0.0", []), null);
  });
});
