// MT-STARTUP-GATE (CFW2002, US-RT-03; IMP-78): the deploy-time startup gate is one gate of 500 ms, JIT and AOT alike; the startup time comes from the platform's `startup_time_ms` of the
// latest version, read with `cf workers versions get`; the budget is --budget-ms, CFW_STARTUP_BUDGET_MS, the size report's startupBudgetMs, else 500.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { tempDir, toolsDir, tool } from "./support.mjs";

const st = await tool("cfw-startup.mjs");

describe("the verdict", () => {
  test("500 ms is the one gate: 500 passes, 501 fails, no warn band, JIT or AOT", () => {
    assert.deepEqual([st.startupVerdict(14), st.startupVerdict(121), st.startupVerdict(200), st.startupVerdict(500), st.startupVerdict(501), st.startupVerdict(null)], ["pass", "pass", "pass", "pass", "fail", "unknown"]);
    assert.equal(st.DEFAULT_STARTUP_BUDGET_MS, 500);
  });
  test("startup_time_ms is read from the platform's JSON and text", () => {
    assert.equal(st.parseStartupMs('{ "startup_time_ms": 38 }'), 38);
    assert.equal(st.parseStartupMs("Worker Startup Time: 21 ms"), 21);
    assert.equal(st.parseStartupMs("nothing"), null);
  });
});

describe("the command", () => {
  /** A project folder with an evaluated config and a fake `cf` that prints the given startup time. @param {number | null} ms @param {number} [budget] */
  function project(ms, budget) {
    const t = tempDir("startup-gate-");
    const out = join(t.dir, ".cloudflare/output/v1/workers/default");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "worker.config.json"), JSON.stringify({ name: "gate-worker" }));
    const cf = join(t.dir, "fake-cf.sh");
    writeFileSync(cf, `#!/bin/sh\necho "$@" > "${join(t.dir, "cf-args.txt")}"\n${ms === null ? 'echo "no data"' : `echo '{"startup_time_ms": ${ms}}'`}\n`);
    chmodSync(cf, 0o755);
    if (budget !== undefined) {
      mkdirSync(join(t.dir, "bin/worker.reports"), { recursive: true });
      writeFileSync(join(t.dir, "bin/worker.reports/size-report.json"), JSON.stringify({ startupBudgetMs: budget }));
    }
    return { dir: t.dir, cf, remove: t.remove };
  }
  const run = (/** @type {{ dir: string, cf: string }} */ p, /** @type {string[]} */ extra = [], env = {}) =>
    spawnSync("node", [join(toolsDir, "cfw-startup.mjs"), ".cloudflare/output", "--cf", p.cf, ...extra], { cwd: p.dir, encoding: "utf8", timeout: 60000, env: { ...process.env, ...env } });

  test("under the budget passes and asks the platform for the latest version of the Worker named in the evaluated config", () => {
    const p = project(38);
    try {
      const r = run(p);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /gate-worker Worker Startup Time 38 ms \(budget 500 ms\): ok/);
      assert.match(readFileSyncText(join(p.dir, "cf-args.txt")), /workers versions get latest --worker gate-worker/);
    } finally {
      p.remove();
    }
  });

  test("over the budget is error CFW2002 in the canonical format, exit 1; AOT and JIT have the same gate", () => {
    const p = project(612);
    try {
      const r = run(p);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /error CFW2002: gate-worker reports a Worker Startup Time of 612 ms, over the budget of 500 ms/);
    } finally {
      p.remove();
    }
  });

  test("the budget comes from --budget-ms, then CFW_STARTUP_BUDGET_MS, then the size report (CloudflareStartupBudgetMs)", () => {
    const p = project(300, 250);
    try {
      assert.equal(run(p).status, 1, "the size report's 250 ms applies");
      assert.equal(run(p, ["--budget-ms", "400"]).status, 0);
      assert.equal(run(p, [], { CFW_STARTUP_BUDGET_MS: "400" }).status, 0);
      assert.equal(run(p, ["--budget-ms", "200"], { CFW_STARTUP_BUDGET_MS: "400" }).status, 1, "the flag wins over the variable");
    } finally {
      p.remove();
    }
  });

  test("an unreadable startup time is a warning, never a pass that hides it; --ms gives it directly", () => {
    const p = project(null);
    try {
      const r = run(p);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /warning CFW2002: .*could not be read/);
      assert.equal(run(p, ["--ms", "900"]).status, 1);
      assert.equal(run(p, ["--ms", "20"]).status, 0);
    } finally {
      p.remove();
    }
  });
});

import { readFileSync } from "node:fs";
function readFileSyncText(/** @type {string} */ f) {
  return readFileSync(f, "utf8");
}
