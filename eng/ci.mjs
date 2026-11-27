// Local CI (DEC-79): stages CI-0 .. CI-4 on macOS, each step with a hard timeout (the child's whole process group is killed on timeout).
//   CI-0 static   node --check of every script, warnings-as-errors build of the shipped projects
//   CI-1 unit     runtime and generator unit tests (UT-HTTP-ROUTE, UT-HTTP-MSG, CT-FRAME, UT-FETCH, GT-HANDLER)
//   CI-2 sdk      pack, then MSBuild SDK integration tests (MT-SDK-*, MT-LOADER-PATCH, MT-SIZE-GATE, MT-CONFIG-VERIFY, determinism)
//   CI-3 workerd  publish HelloWorker and Orders, MT-LEDGER, then WT-QUICKSTART, WT-ASYNC-*, WT-NOCODEGEN, WT-D1 under `cf dev`
//   CI-4 templates  the template pack: TT-PROJECT, TT-ITEMS, TT-VSCODE, TT-AOT and WT-QUICKSTART (generated project -> publish -> cf dev -> curl)
// Usage: node eng/ci.mjs [--stage CI-1[,CI-2]] [--bursts N]
import { runSteps } from "./lib/runner.mjs";
import { staticSteps, sdkSteps, unitSteps, workerdSteps, templateSteps } from "./lib/steps.mjs";

const args = process.argv.slice(2);
const stageArg = args.includes("--stage") ? args[args.indexOf("--stage") + 1].split(",") : null;
const bursts = args.includes("--bursts") ? Number(args[args.indexOf("--bursts") + 1]) : 50;

const stages = [
  ["CI-0", () => staticSteps()],
  ["CI-1", () => unitSteps()],
  ["CI-2", () => sdkSteps()],
  ["CI-3", () => workerdSteps({ bursts })],
  ["CI-4", () => templateSteps()],
];

const started = Date.now();
/** @type {string[]} */
const summary = [];
let ok = true;
for (const [name, steps] of stages) {
  if (stageArg && !stageArg.includes(name)) continue;
  const r = await runSteps(name, steps(), { quietPass: true });
  summary.push(`${r.ok ? "PASS" : "FAIL"} ${name}`);
  if (!r.ok) {
    ok = false;
    break;
  }
}
console.log(`\n=== CI ${ok ? "GREEN" : "RED"} (${((Date.now() - started) / 60000).toFixed(1)} min): ${summary.join(", ")} ===`);
process.exit(ok ? 0 : 1);
