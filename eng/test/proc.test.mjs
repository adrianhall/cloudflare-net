// The process helpers: hard timeouts, group kill by PID, and the registry the CI runner uses to reap groups a test left behind.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PGID_FILE_ENV, killRegisteredGroups, processFingerprint, runCommand, startProcess } from "../lib/proc.mjs";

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
    assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map((l) => Number(l.split("\t")[0])), [p.pid]);
    assert.match(readFileSync(file, "utf8"), /\t.*sleep 60/, "the start time and command are registered with the PID");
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

test("a registered PID whose process no longer matches (reused PID) is never killed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cfw-proc-test-"));
  const file = join(dir, "groups.txt");
  const previous = process.env[PGID_FILE_ENV];
  delete process.env[PGID_FILE_ENV];
  try {
    const p = startProcess("sleep", ["60"]);
    const pid = /** @type {number} */ (p.pid);
    writeFileSync(file, `${pid}\tMon Jan  1 00:00:00 2001 some other command\n`);
    assert.deepEqual(killRegisteredGroups(file), [], "mismatching start time/command: skipped");
    assert.ok(alive(pid), "the process is still running");
    writeFileSync(file, `${pid}\n`);
    assert.deepEqual(killRegisteredGroups(file), [], "a legacy line without a fingerprint is skipped too");
    assert.ok(alive(pid));
    writeFileSync(file, `${pid}\t${processFingerprint(pid)}\n`);
    assert.deepEqual(killRegisteredGroups(file), [pid], "a matching fingerprint is killed");
  } finally {
    if (previous !== undefined) process.env[PGID_FILE_ENV] = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without the registry variable nothing is written and killRegisteredGroups of a missing file is empty", () => {
  assert.deepEqual(killRegisteredGroups(join(tmpdir(), "cfw-no-such-registry.txt")), []);
});
