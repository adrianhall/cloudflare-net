// Functional check: starts `cf dev` for the currently staged spikes/S1 worker on a private port, requests hello and the
// interop routes, then stops ONLY the process group it started. Local only.
//   node scripts/functional.mjs <label> [port]
import { spawn } from "node:child_process";
import { join } from "node:path";

const label = process.argv[2] ?? "staged";
const port = process.argv[3] ?? "8793";
const s1 = join(import.meta.dirname, "../../S1");
const dev = spawn("cf", ["dev", "--", "--port", port], { cwd: s1, stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = "";
dev.stdout.on("data", (d) => (log += d));
dev.stderr.on("data", (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 80 && !/Ready on/.test(log); i++) await sleep(250);
const result = { label, port, ready: /Ready on/.test(log) };
async function get(path) {
  const r = await fetch(`http://localhost:${port}${path}`, { signal: AbortSignal.timeout(40000) }).catch((e) => ({ status: 0, text: async () => `FETCH ERROR ${e}` }));
  return { status: r.status, body: (await r.text()).replace(/\s+/g, " ").slice(0, 220) };
}
if (result.ready) {
  result.hello = await get("/");
  result.asyncImport = await get("/interop/async-import?ms=5");
  result.bytes = await get("/interop/bytes?data=ok");
}
process.kill(-dev.pid, "SIGTERM"); // our own process group only
await sleep(1500);
result.devLogErrors = log.replace(/\u001b\[[0-9;]*m/g, "").split("\n").filter((l) => /ERROR|Error/.test(l)).slice(0, 3).map((l) => l.trim().slice(0, 240));
console.log(JSON.stringify(result, null, 1));
