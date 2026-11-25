// DEC-65 matrix: for each entry kind, N sequential invocations on one isolate, read back from the Recorder DO log.
// Local:    node scripts/pump-matrix.mjs --local --pump on|off [--kinds fetch,do,queue,workflow,scheduled] [--n 3] [--out results/x.json]
//           (starts `cf dev` itself on a fresh state, one fresh dev server per kind so a hang in one kind cannot mask another)
// Deployed: node scripts/pump-matrix.mjs --url https://cfnet-s5.<domain> --pump on|off [--kinds ...] [--cron-wait 200]
//           (requests carry the service-token header file via curl `-H @file`; the Worker must already be deployed with S5_PUMP=<pump>)
// Sequential on purpose: overlapping invocations wedge the runtime (see spike-s5-result.md, finding "concurrency").
import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { HEADERS_FILE } from "@cfnet/spikes-shared/lib/service-token.mjs";
import { resolveHost } from "@cfnet/spikes-shared/lib/measure.mjs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const local = args.includes("--local");
const pumpMode = arg("pump", "on");
const kinds = arg("kinds", "fetch,do,queue,workflow,scheduled").split(",");
const N = Number(arg("n", 3));
const cronWait = Number(arg("cron-wait", 200));
const PORT = 8799;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let base = local ? `http://localhost:${PORT}` : arg("url");
let pinned = null;

async function get(path, { timeout = 25 } = {}) {
  const curlArgs = ["-s", "-m", String(timeout), "-w", "\n__S__%{http_code}"];
  if (!local) {
    const host = new URL(base).host;
    pinned ??= await resolveHost(host);
    if (pinned) curlArgs.push("--resolve", `${host}:443:${pinned}`);
    curlArgs.push("-H", `@${HEADERS_FILE}`);
  }
  curlArgs.push(base + path);
  const r = spawnSync("curl", curlArgs, { encoding: "utf8" });
  const out = r.stdout ?? "";
  const i = out.lastIndexOf("\n__S__");
  let body = i >= 0 ? out.slice(0, i) : out;
  let parsed = null;
  try { parsed = JSON.parse(body); } catch {}
  return { status: Number(i >= 0 ? out.slice(i + 6) : 0), body: body.slice(0, 300), json: parsed };
}

async function log() {
  const r = await get("/log?limit=500");
  return Array.isArray(r.json) ? r.json : [];
}

async function waitFor(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const l = await log();
    if (pred(l)) return l;
    await sleep(1000);
  }
  return log();
}

const count = (l, kind, phase) => l.filter((r) => r.kind === kind && r.phase === phase).length;

const strict = pumpMode === "strict";
// "done" counter for log-observed kinds: `end`/`error` events, or (strict) `start` events (the outcome arrives as prev= on the next start).
const done = (l, kind) => (strict ? count(l, kind, "start") : count(l, kind, "end") + count(l, kind, "error"));
const prevs = (l, kind) => [...new Set(l.filter((r) => r.kind === kind && r.phase === "start").map((r) => /prev=(ok#\d+)/.exec(r.detail)?.[1]).filter(Boolean))];

const results = {};

async function runKind(kind) {
  const res = { invocations: [] };
  if (kind === "fetch" || kind === "do") {
    for (let i = 0; i < N + 1; i++) {
      const r = await get(kind === "fetch" ? "/async?ms=20" : "/do/async?ms=20");
      res.invocations.push({ status: r.status, isolate: r.json?.isolate, seq: r.json?.seq, ok: r.status === 200, note: r.status === 200 ? undefined : r.body.slice(0, 120) });
    }
  } else if (kind === "queue") {
    for (let i = 0; i < (strict ? N + 1 : N); i++) {
      const before = done(await log(), "queue");
      await get("/enqueue?n=1");
      const l = await waitFor((l) => done(l, "queue") > before, 20000);
      const got = done(l, "queue") > before;
      res.invocations.push({ ok: got, note: got ? undefined : "no end/start event within 20 s" });
      if (!got) break; // a hung consumer is retried by the queue; further sends would overlap with the retries
    }
  } else if (kind === "workflow") {
    for (let i = 0; i < N; i++) {
      const s = await get(`/workflow/start?name=wf${i}&ms=30&steps=5`);
      const id = s.json?.id;
      let st = null;
      for (let t = 0; t < 25; t++) {
        st = (await get(`/workflow/status?id=${id}`)).json;
        if (st && ["complete", "errored", "terminated"].includes(st.status)) break;
        await sleep(1000);
      }
      res.invocations.push({ id, status: st?.status, ok: st?.status === "complete", isolates: st?.output ? [st.output.a.isolate, st.output.b.isolate, ...(st.output.extra ?? []).map((x) => x.isolate)] : undefined, seqs: st?.output ? [st.output.b.seq, ...(st.output.extra ?? []).map((x) => x.seq)] : undefined, error: st?.error });
      if (st?.status !== "complete") break;
    }
  } else if (kind === "scheduled") {
    if (local) {
      for (let i = 0; i < (strict ? N + 1 : N); i++) {
        const before = done(await log(), "scheduled");
        const r = await get("/cdn-cgi/handler/scheduled");
        const l = await waitFor((l) => done(l, "scheduled") > before, 8000);
        res.invocations.push({ status: r.status, ok: done(l, "scheduled") > before });
      }
    } else {
      const l = await waitFor((l) => done(l, "scheduled") >= N + (strict ? 1 : 0), cronWait * 1000);
      res.invocations.push({ cronDone: done(l, "scheduled"), cronStarts: count(l, "scheduled", "start") });
    }
  }
  const l = await log();
  res.log = l.map((r) => `${r.kind}/${r.phase}#${r.seq}@${r.isolate}`);
  res.completedPrev = { queue: prevs(l, "queue"), scheduled: prevs(l, "scheduled") };
  res.byKind = { start: l.filter((r) => r.phase === "start").length, end: l.filter((r) => r.phase === "end").length, error: l.filter((r) => r.phase === "error").length };
  res.isolates = [...new Set(l.map((r) => r.isolate))];
  return res;
}

let dev;
async function startDev() {
  rmSync(".cloudflare/state", { recursive: true, force: true });
  dev = spawn("npx", ["cf", "dev", "--", "--port", String(PORT), "--test-scheduled"], { env: { ...process.env, S5_PUMP: pumpMode }, detached: true, stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    if ((await get("/")).status === 200) return;
  }
  throw new Error("cf dev did not start");
}
function stopDev() {
  if (dev) try { process.kill(-dev.pid, "SIGTERM"); } catch {}
  // Kill only what listens on our port (a pkill by name would also kill other agents' dev servers).
  const pids = spawnSync("lsof", ["-ti", `tcp:${PORT}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  for (const pid of pids) try { process.kill(Number(pid), "SIGTERM"); } catch {}
  spawnSync("sleep", ["2"]);
  dev = undefined;
}

for (const kind of kinds) {
  if (local) await startDev();
  else await get("/log/clear");
  results[kind] = await runKind(kind);
  const ok = results[kind].invocations.filter((i) => i.ok).length;
  console.log(`[${local ? "local" : "deployed"} pump=${pumpMode}] ${kind}: ${ok}/${results[kind].invocations.length} ok; ${JSON.stringify(results[kind].byKind)}; isolates=${results[kind].isolates}${strict ? " completed(prev)=" + JSON.stringify(results[kind].completedPrev[kind] ?? []) : ""}`);
  if (local) stopDev();
}
const out = arg("out");
if (out) writeFileSync(out, JSON.stringify({ when: new Date().toISOString(), mode: local ? "local" : "deployed", pump: pumpMode, n: N, results }, null, 2) + "\n");
