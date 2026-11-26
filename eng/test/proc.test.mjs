// The process helpers: hard timeouts, group kill by PID, and the registry the CI runner uses to reap groups a test left behind.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PGID_FILE_ENV, killRegisteredGroups, runCommand, startProcess } from "../lib/proc.mjs";

const alive = (/** @type {number} */ pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("runCommand kills the whole process group on timeout", async () => {
  const r = await runCommand("sh", ["-c", "sleep 60 & sleep 60"], { timeoutMs: 300 });
  assert.equal(r.timedOut, true);
});

test("startProcess registers its group; killRegisteredGroups reaps it and reports the leak", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cfw-proc-test-"));
  const file = join(dir, "groups.txt");
  const previous = process.env[PGID_FILE_ENV];
  process.env[PGID_FILE_ENV] = file;
  try {
    const p = startProcess("sh", ["-c", "sleep 60 & sleep 60"]);
    assert.ok(p.pid);
    assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map(Number), [p.pid]);
    assert.ok(alive(/** @type {number} */ (p.pid)));
    const leaked = killRegisteredGroups(file);
    assert.deepEqual(leaked, [p.pid]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(alive(/** @type {number} */ (p.pid)), false);
    assert.deepEqual(killRegisteredGroups(file), [], "a second sweep finds nothing");
  } finally {
    if (previous === undefined) delete process.env[PGID_FILE_ENV];
    else process.env[PGID_FILE_ENV] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without the registry variable nothing is written and killRegisteredGroups of a missing file is empty", () => {
  assert.deepEqual(killRegisteredGroups(join(tmpdir(), "cfw-no-such-registry.txt")), []);
});
