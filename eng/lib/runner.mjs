// Runs steps with per-step hard timeouts and prints a summary with the test counts the steps report.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGID_FILE_ENV, killRegisteredGroups, listProcesses, runCommand } from "./proc.mjs";

/** @param {string} output @param {string} kind */
function testCounts(output, kind) {
  if (kind === "dotnet-test") {
    const sum = [...output.matchAll(/total: (\d+)\s+failed: (\d+)\s+succeeded: (\d+)/g)].at(-1);
    return sum ? `${sum[3]}/${sum[1]} passed` : "";
  }
  if (kind === "node-test") {
    const tests = /ℹ tests (\d+)/.exec(output)?.[1];
    const pass = /ℹ pass (\d+)/.exec(output)?.[1];
    return tests ? `${pass}/${tests} passed` : "";
  }
  return "";
}

/**
 * @param {string} stageName
 * @param {import("./steps.mjs").Step[]} steps
 * @param {{ quietPass?: boolean }} [o]
 * @returns {Promise<{ ok: boolean, rows: string[] }>}
 */
export async function runSteps(stageName, steps, o = {}) {
  /** @type {string[]} */
  const rows = [];
  let ok = true;
  console.log(`\n=== ${stageName} ===`);
  for (const step of steps) {
    const started = Date.now();
    console.log(`\n--- ${step.name}\n$ ${step.cmd} ${step.args.join(" ")}   (cwd ${step.cwd}, timeout ${step.timeoutMs / 1000}s)`);
    // Every process group a test starts with startProcess registers itself here; they are killed by PID when the step ends or times out,
    // not only the step's own group.
    const registryDir = mkdtempSync(join(tmpdir(), "cfw-pgids-"));
    const registry = join(registryDir, "groups.txt");
    const onSignal = () => {
      killRegisteredGroups(registry);
      process.exit(130);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    const r = await runCommand(step.cmd, step.args, { cwd: step.cwd, timeoutMs: step.timeoutMs, env: { ...step.env, [PGID_FILE_ENV]: registry } });
    const leaked = killRegisteredGroups(registry);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    rmSync(registryDir, { recursive: true, force: true });
    if (leaked.length) console.log(`note: killed ${leaked.length} process group(s) that the step left running: ${leaked.join(", ")}`);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const passed = r.code === 0 && !r.timedOut;
    if (!passed || !o.quietPass) console.log(r.output.length > 6000 && passed ? r.output.slice(-3000) : r.output);
    const counts = testCounts(r.output, step.kind ?? "plain");
    rows.push(`${passed ? "PASS" : r.timedOut ? "TIMEOUT" : "FAIL"}  ${seconds.padStart(7)}s  ${step.name}${counts ? `  [${counts}]` : ""}`);
    if (!passed) {
      ok = false;
      console.log(`!!! ${stageName}: step failed${r.timedOut ? ` (killed after ${step.timeoutMs / 1000}s)` : ` (exit ${r.code})`}: ${step.name}`);
      break;
    }
  }
  console.log(`\n${stageName} summary:\n${rows.map((r) => "  " + r).join("\n")}`);
  const leftovers = ["workerd", "wrangler", "cf dev"].flatMap((f) => listProcesses(f)).filter((l) => !l.includes("ps -axo"));
  if (leftovers.length) console.log(`note: processes that look like dev servers are running (not started by this run, or leaked):\n${leftovers.join("\n")}`);
  return { ok, rows };
}
