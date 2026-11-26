// Starts/stops a local `cf dev` for one S10 mode on one port. Only ever kills what it started (process group) or what listens on its own port.
import { spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

const sleep = (t) => new Promise((r) => setTimeout(r, t));

export async function startDev({ mode, trace = "0", port, cwd = process.cwd() }) {
  // `cwd`: run `cf dev` from another copy of the spike (e.g. out/deploy-c2) so that a long local run in spikes/S10 keeps its own build directory.
  rmSync(`${cwd}/.cloudflare/state`, { recursive: true, force: true });
  const dev = spawn("npx", ["cf", "dev", "--", "--port", String(port)], {
    cwd,
    env: { ...process.env, S10_MODE: mode, S10_TRACE: trace },
    detached: true,
    stdio: "ignore",
  });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      const r = await fetch(`${base}/info`, { signal: AbortSignal.timeout(3000) });
      if (r.status === 200) {
        const j = await r.json();
        if (j.mode === mode) return { base, dev, port };
      }
    } catch {}
  }
  stopDev({ dev, port });
  throw new Error(`cf dev (${mode}) did not start on ${port}`);
}

export function stopDev({ dev, port }) {
  if (dev) try { process.kill(-dev.pid, "SIGTERM"); } catch {}
  const pids = spawnSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  for (const pid of pids) try { process.kill(Number(pid), "SIGTERM"); } catch {}
  spawnSync("sleep", ["1"]);
}
