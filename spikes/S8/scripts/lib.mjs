// Local `cf dev` helpers for S8. One workerd process per scenario, on ports 8820-8829 (this spike's range).
// The process group is killed by PID at the end; nothing is ever killed by name.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

let nextPort = 8820;
export const MiB = 1048576;
export const mb = (b) => (b / MiB).toFixed(1);

/** Starts `cf dev` and returns {get, log, stop}. `get(path)` parses JSON, or returns {status, text} for non-JSON. */
export async function startDev(port = nextPort++) {
  const dev = spawn("cf", ["dev", "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120 && !/Ready on/.test(log); i++) await sleep(250);
  if (!/Ready on/.test(log)) {
    process.kill(-dev.pid, "SIGTERM");
    throw new Error("cf dev did not start: " + log.slice(-400));
  }
  const get = async (path, { timeoutMs = 120000 } = {}) => {
    let r;
    try {
      r = await fetch(`http://localhost:${port}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      return { status: 0, text: `fetch failed: ${e.cause?.code ?? e.message}` };
    }
    const text = await r.text();
    try {
      return { status: r.status, json: JSON.parse(text), text };
    } catch {
      return { status: r.status, text };
    }
  };
  return {
    port,
    get,
    log: () => log,
    stop: async () => {
      try { process.kill(-dev.pid, "SIGTERM"); } catch { /* already gone */ }
      await sleep(800);
    },
  };
}
