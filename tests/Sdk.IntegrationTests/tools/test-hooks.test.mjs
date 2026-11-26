// Test-hook stripping and the CFW2014 guard: production host files carry no seam; scan refuses a non-test folder that does.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { hostDir, tempDir, tool } from "./support.mjs";

const stage = await tool("cfw-stage.mjs");
const scan = await tool("cfw-scan.mjs");

describe("stripTestHooks", () => {
  test("removes every marked region and the production host.mjs has no seam left", () => {
    const stripped = stage.stripTestHooks(readFileSync(join(hostDir, "host.mjs"), "utf8"));
    assert.doesNotMatch(stripped, /@cfw:test-hooks|disableLock|testHooks/);
    assert.match(stripped, /let locked = true;/);
  });

  test("the source host.mjs does carry the seam inside markers", () => {
    const source = readFileSync(join(hostDir, "host.mjs"), "utf8");
    assert.match(source, /@cfw:test-hooks-start/);
    assert.match(source, /disableLock/);
  });

  test("an unbalanced marker throws", () => {
    assert.throws(() => stage.stripTestHooks("a /*@cfw:test-hooks-start*/ b"), /unbalanced/);
    assert.throws(() => stage.stripTestHooks("a /*@cfw:test-hooks-end*/ b"), /unbalanced/);
  });
});

describe("CFW2014 in the scan", () => {
  /** @param {Record<string, string>} files */
  function folder(files) {
    const t = tempDir("cfw-hooks-");
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(t.dir, name, ".."), { recursive: true });
      writeFileSync(join(t.dir, name), text);
    }
    return t;
  }

  test("a seam in a non-test folder is reported", () => {
    const t = folder({ "host.mjs": "export const testHooks = {}; /*@cfw:test-hooks-start*/ x /*@cfw:test-hooks-end*/\n" });
    try {
      assert.equal(scan.testHookFindings([t.dir]).length, 1);
    } finally {
      t.remove();
    }
  });

  test("the hook module in a non-test folder is reported, a stripped folder is clean, a test build is exempt", () => {
    const hooked = folder({ "host-test-hooks.mjs": "export {};\n", "host.mjs": "export {};\n" });
    const clean = folder({ "host.mjs": "export {};\n" });
    const test_ = folder({ "host-test-hooks.mjs": "export {};\n", "host.mjs": "let disableLock;\n", "dotnet/stage-manifest.json": '{"testHooks":true}' });
    try {
      assert.equal(scan.testHookFindings([hooked.dir]).length, 1);
      assert.equal(scan.testHookFindings([clean.dir]).length, 0);
      assert.equal(scan.testHookFindings([test_.dir]).length, 0);
    } finally {
      hooked.remove();
      clean.remove();
      test_.remove();
    }
  });
});
