// Short DO lifecycle run (DEC-47) + startup_time_ms comparison, all deploys through the shared harness.
//   created -> inc x3 -> renamed -> get (3) -> inc (4) -> `cf workers versions get` -> deleted -> verify
// Usage (from spikes/S5): node scripts/do-sequence.mjs     Writes results/do-sequence-*.log and results/startup-versions-get.json.
// Does NOT tear the Worker down; run `npx spike teardown` (and the manual cleanup in the result doc §12) afterwards.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const clean = (s) =>
  s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\.cfapps\.uk/g, ".<domain>").replace(/cf-adrian-hall-internal-demo/g, "<team>").replace(/[0-9a-f]{32}/g, "<id32>").replace(/id [0-9a-f]{8}…/g, "id <prefix>…");
const run = (cmd, args, env = {}) => spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, ...env } });
const logLines = [];
const say = (s) => { logLines.push(s); console.log(s); };

function deploy(step) {
  run("node", ["scripts/build.mjs", "--extras", "0", "--do-step", step]);
  const r = run("npx", ["spike", "deploy"], { S5_PUMP: "on", S5_DO_STEP: step });
  const out = clean(r.stdout + r.stderr);
  writeFileSync(`results/do-sequence-deploy-${step}.log`, out);
  const rec = out.split("\n").filter((l) => /reconciliation|Created:|Renamed:|Deleted:|stale_tombstone|Safe to remove|Worker Startup Time|Current Version ID|Uploaded/.test(l));
  say(`--- deploy ${step} (exit ${r.status})\n${rec.join("\n")}`);
  return out;
}
const req = (path) => clean(run("npx", ["spike", "req", "--path", path]).stdout).replace(/\s+/g, " ").trim();

deploy("created");
for (let i = 0; i < 3; i++) say(`created: GET /counter/inc -> ${req("/counter/inc")}`);

const renamedOut = deploy("renamed");
say(`renamed: GET /counter/get -> ${req("/counter/get")}   (expect value 3)`);
say(`renamed: GET /counter/inc -> ${req("/counter/inc")}   (expect value 4)`);

// startup_time_ms from the API-backed command, compared with the deploy line of the same version
const deployedVersion = /Current Version ID: (\S+)/.exec(renamedOut)?.[1];
const deployLine = /Worker Startup Time: (\d+) ms/.exec(renamedOut)?.[1];
const g = run("npx", ["cf", "workers", "versions", "get", deployedVersion, "--worker", "cfnet-s5"]);
let startup = null;
try { startup = JSON.parse(g.stdout).startup_time_ms; } catch { /* reported below */ }
const rec = { command: "cf workers versions get <version-id> --worker cfnet-s5", versionId: deployedVersion, startup_time_ms: startup, deployOutputLine: `Worker Startup Time: ${deployLine} ms`, equal: startup === Number(deployLine) };
writeFileSync("results/startup-versions-get.json", JSON.stringify(rec, null, 2) + "\n");
say(`versions get: ${JSON.stringify(rec)}`);
const latest = run("npx", ["cf", "workers", "versions", "get", "latest", "--worker", "cfnet-s5"]);
try { say(`versions get latest: id ${JSON.parse(latest.stdout).id} startup_time_ms ${JSON.parse(latest.stdout).startup_time_ms}`); } catch { say("versions get latest: not JSON"); }

deploy("deleted");
say(`deleted: GET /counter/get -> ${req("/counter/get")}`);
writeFileSync("results/do-sequence-summary.log", logLines.join("\n") + "\n");
