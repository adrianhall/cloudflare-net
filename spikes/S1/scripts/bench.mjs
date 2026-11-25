// Variant benchmark for DEC-17 / globalization comparisons (S1 chunk C).
//   node scripts/bench.mjs <variant> [--local 4] [--deploys 3]     (SPIKE_WORKER selects the Worker for deploys)
// Stages the variant (no re-publish), then:
//   * local: starts `cf dev` N times (fresh isolate each) and records the first-request init time (/_diag initMs)
//     and the wall time of the first request;
//   * deployed: runs `cf deploy` M times, recording its wall duration, "Worker Startup Time" and upload size,
//     then one authenticated request to confirm the Worker serves hello.
// Writes out/bench-<variant>.json.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const variant = process.argv[2];
const arg = (k, d) => (process.argv.includes(`--${k}`) ? Number(process.argv[process.argv.indexOf(`--${k}`) + 1]) : d);
const localRuns = arg("local", 4);
const deploys = arg("deploys", 3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const b = spawnSync("node", ["scripts/build.mjs", "--variant", variant, "--no-publish"], { encoding: "utf8" });
if (b.status !== 0 && !/build OK/.test(b.stdout)) throw new Error("build failed:\n" + b.stdout.slice(-800));

const result = { variant, local: [], deploys: [] };

for (let i = 0; i < localRuns; i++) {
  const dev = spawn("cf", ["dev"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  for (let k = 0; k < 80 && !/Ready on/.test(log); k++) await sleep(250);
  const t0 = Date.now();
  const r1 = await fetch("http://localhost:8787/").catch(() => null);
  const firstMs = Date.now() - t0;
  const diag = await (await fetch("http://localhost:8787/_diag")).json().catch(() => ({}));
  result.local.push({ firstRequestMs: firstMs, status: r1?.status, initMs: diag.initMs });
  process.kill(-dev.pid, "SIGTERM");
  await sleep(1000);
}

for (let i = 0; i < deploys; i++) {
  const t0 = Date.now();
  const d = spawnSync("cf", ["deploy"], { encoding: "utf8" });
  const out = d.stdout + d.stderr;
  result.deploys.push({
    exit: d.status,
    deploySeconds: Number(((Date.now() - t0) / 1000).toFixed(1)),
    startupMs: Number(/Worker Startup Time: (\d+) ms/.exec(out)?.[1]),
    upload: /Total Upload: ([^\n]+)/.exec(out)?.[1],
    uploadedSeconds: Number(/Uploaded [^\n(]*\(([\d.]+) sec\)/.exec(out)?.[1]),
    triggersSeconds: Number(/Deployed [^\n(]*triggers \(([\d.]+) sec\)/.exec(out)?.[1]),
    error: d.status === 0 ? undefined : out.replace(/\u001b\[[0-9;]*m/g, "").slice(-600),
  });
  await sleep(1500);
}
const req = spawnSync("node", ["../shared/cli/spike.mjs", "req", "."], { encoding: "utf8" });
result.deployedHello = req.stdout.trim().split("\n").slice(0, 2).join(" ").slice(0, 120);
mkdirSync("out", { recursive: true });
writeFileSync(`out/bench-${variant}.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
