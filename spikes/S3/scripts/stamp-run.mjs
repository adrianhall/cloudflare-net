// Runs a command, prefixes every stdout/stderr chunk with the elapsed time, optionally lists matching
// processes while it runs, and kills it after N seconds. Used to prove WHEN a line is emitted.
// Usage: node scripts/stamp-run.mjs --kill-after 12 [--ps Orders.Tests] [--env K=V]... -- <cmd> <args...>
import { spawn, spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const opts = argv.slice(0, sep);
const cmd = argv.slice(sep + 1);
const get = (f) => (opts.includes(f) ? opts[opts.indexOf(f) + 1] : undefined);
const killAfter = Number(get("--kill-after") ?? 15);
const psPattern = get("--ps");
const env = { ...process.env };
opts.forEach((o, i) => { if (o === "--env") { const [k, v] = opts[i + 1].split("="); env[k] = v; } });

const t0 = Date.now();
const stamp = () => `[+${String(Date.now() - t0).padStart(6)} ms]`;
const child = spawn(cmd[0], cmd.slice(1), { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
for (const stream of [child.stdout, child.stderr]) {
  let buf = "";
  stream.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) { console.log(`${stamp()} ${buf.slice(0, i)}`); buf = buf.slice(i + 1); }
  });
  stream.on("end", () => { if (buf) console.log(`${stamp()} ${buf}`); });
}
child.on("exit", (code, sig) => console.log(`${stamp()} <process exited: code=${code} signal=${sig}>`));
if (psPattern) {
  setTimeout(() => {
    const r = spawnSync("sh", ["-c", `ps -axo pid,stat,command | grep '${psPattern}' | grep -v grep | grep -v stamp-run`], { encoding: "utf8" });
    console.log(`${stamp()} <ps while waiting>\n${r.stdout.trim().split("\n").map((l) => "    " + l.slice(0, 150)).join("\n")}`);
  }, Math.max(1000, (killAfter - 2) * 1000));
}
setTimeout(() => { console.log(`${stamp()} <killing after ${killAfter} s>`); try { process.kill(-child.pid, "SIGTERM"); } catch {} }, killAfter * 1000);
await new Promise((r) => setTimeout(r, killAfter * 1000 + 3000));
