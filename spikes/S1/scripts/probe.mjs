// Local probe for one variant: build (stage + variant files), `cf deploy --dry-run` (upload size), run `cf dev`,
// fetch /, /_diag, /audit and the interop routes, stop, print a JSON summary (also written to out/probe-<variant>.json).
// Usage: node scripts/probe.mjs <variant> [--publish]      (--publish re-runs dotnet publish; needed after C# changes / for debug)
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const variant = process.argv[2];
if (!variant) {
  console.error("usage: node scripts/probe.mjs <variant> [--publish]");
  process.exit(2);
}
const publish = process.argv.includes("--publish");

const b = spawnSync("node", ["scripts/build.mjs", "--variant", variant, ...(publish ? [] : ["--no-publish"])], { encoding: "utf8" });
const scanTail = b.stdout.split("\n").filter((l) => l.startsWith("cfw-scan:") || l.startsWith("build OK") || l.startsWith("build failed")).join(" | ");
const scanFindings = b.stdout.split("\n").filter((l) => /\[[A-Za-z.\-]+\]/.test(l) && !l.startsWith("ACCEPTED")).length;

const dry = spawnSync("cf", ["deploy", "--dry-run"], { encoding: "utf8" });
const upload = /Total Upload: ([^\n]+)/.exec(dry.stdout + dry.stderr)?.[1] ?? `(no size line; exit ${dry.status}) ${(dry.stdout + dry.stderr).slice(-300)}`;

const dev = spawn("cf", ["dev"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
let log = "";
dev.stdout.on("data", (d) => (log += d));
dev.stderr.on("data", (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p) => {
  const res = await fetch(`http://localhost:8787${p}`, { signal: AbortSignal.timeout(30000) }).catch((e) => ({ status: 0, text: async () => `FETCH ERROR ${e}` }));
  return { status: res.status, body: (await res.text()).slice(0, 400000) };
};

const result = { variant, build: scanTail, scanFindingLines: scanFindings, upload };
try {
  for (let i = 0; i < 60 && !/Ready on/.test(log); i++) await sleep(500);
  result.ready = /Ready on/.test(log);
  result.root = await get("/");
  for (const p of ["/_diag", "/audit"]) {
    const r = await get(p);
    try { result[p] = { status: r.status, ...JSON.parse(r.body) }; } catch { result[p] = r; }
  }
  if (variant === "release" || variant === "debug") {
    result.interop = {};
    for (const p of ["/interop/async-export?name=A&ms=20", "/interop/sync-import?text=hi", "/interop/async-import?ms=20", "/interop/fetch", "/interop/bytes", "/interop/async-import?ms=5"]) {
      result.interop[p] = await get(p);
    }
  }
} finally {
  process.kill(-dev.pid, "SIGTERM");
  await sleep(500);
  result.devLogTail = log.replace(/\u001b\[[0-9;]*m/g, "").split("\n").filter(Boolean).slice(-12);
}
mkdirSync("out", { recursive: true });
writeFileSync(`out/probe-${variant}.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
