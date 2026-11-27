// Runs one test layer (replaces eng/test.ps1, DEC-79). Usage: node eng/test.mjs --layer static|unit|generator|sdk|workerd|templates|tools [--bursts N]
import { runSteps } from "./lib/runner.mjs";
import { layers, workerdSteps } from "./lib/steps.mjs";

const args = process.argv.slice(2);
const layer = args.includes("--layer") ? args[args.indexOf("--layer") + 1] : undefined;
const bursts = args.includes("--bursts") ? Number(args[args.indexOf("--bursts") + 1]) : 50;
if (!layer || !(layer in layers)) {
  console.error(`usage: node eng/test.mjs --layer ${Object.keys(layers).join("|")} [--bursts N]`);
  process.exit(2);
}
const steps = layer === "workerd" ? workerdSteps({ bursts }) : layers[/** @type {keyof typeof layers} */ (layer)]();
const r = await runSteps(layer, steps);
process.exit(r.ok ? 0 : 1);
