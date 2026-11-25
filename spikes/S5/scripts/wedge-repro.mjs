// Local reproducer for the "overlapping invocations wedge the .NET runtime" finding (spike S5, §6 of the result doc).
// Usage (from spikes/S5, after `node scripts/build.mjs`): node scripts/wedge-repro.mjs [--pump on,off] [--k 2,3] [--routes sync,async,js] [--ms 300] [--warm route|hello] [--follow-ms 20] [--test-scheduled] [--client fetch|curl] [--out results/wedge-local.json]
// For each (pump, route, K) it starts a FRESH `cf dev` (so one case cannot poison the next), then:
//   1. one warm call to the route (starts the runtime, must succeed),
//   2. a burst of K concurrent requests to the route (all issued before any completes),
//   3. FOLLOW sequential requests (also the warm route, plus a sync `/hello` control) to see whether the failure persists.
// Routes: `invoke` = /async (async C# preceded by Recorder-DO I/O, the route of the first observation), `async` = /raw/async (C# Task.Delay + JS promise), `sync` = /raw/sync (sync C# calls around a JS timer), `js` = /raw/js (JS timer only).
// PUMP is the host's DEC-65 timer pump (`S5_PUMP=on|off`); neither route does I/O after the managed call, so `off` is a strict test.
import { spawn, spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const pumps = arg("pump", "on,off").split(",");
const ks = arg("k", "2,3").split(",").map(Number);
const routes = arg("routes", "sync,async,js").split(",");
const ms = Number(arg("ms", 300));
const followMs = Number(arg("follow-ms", ms)); // delay used by the follow-up requests
const warmMode = arg("warm", "route"); // route: warm with the route under test; hello: warm only with sync /hello (no async C# call before the burst)
const FOLLOW = 3;
const PORT = 8799;
const base = `http://localhost:${PORT}`;
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const PATH = { sync: "/raw/sync", async: "/raw/async", js: "/raw/js", invoke: "/async" };

let callMs = ms; // delay passed to the route; the follow-up phase can use a different value (--follow-ms)
const useCurl = arg("client", "fetch") === "curl"; // `curl` = one curl process per request, as in the first manual observation

function curlCall(url, t0) {
  return new Promise((resolve) => {
    const c = spawn("curl", ["-s", "-m", "20", "-w", "\n__S__%{http_code}", url], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("close", () => {
      const i = out.lastIndexOf("\n__S__");
      const status = Number(out.slice(i + 6));
      const body = out.slice(0, i).replace(/\s+/g, " ").trim();
      resolve({ status, ms: Math.round(performance.now() - t0), body: status === 200 ? body.slice(0, 60) : body.slice(0, 200) });
    });
  });
}

async function call(path) {
  const t0 = performance.now();
  if (useCurl) return curlCall(`${base}${path}${path.includes("?") ? "&" : "?"}ms=${callMs}`, t0);
  try {
    const res = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}ms=${ms}`, { signal: AbortSignal.timeout(20000) });
    const body = (await res.text()).replace(/\s+/g, " ").trim();
    return { status: res.status, ms: Math.round(performance.now() - t0), body: res.status === 200 ? body.slice(0, 60) : body.slice(0, 200) };
  } catch (e) {
    return { status: 0, ms: Math.round(performance.now() - t0), body: String(e).slice(0, 200) };
  }
}

let dev;
async function startDev(pump) {
  rmSync(".cloudflare/state", { recursive: true, force: true });
  dev = spawn("npx", ["cf", "dev", "--", "--port", String(PORT), ...(args.includes("--test-scheduled") ? ["--test-scheduled"] : [])], { env: { ...process.env, S5_PUMP: pump }, detached: true, stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    if ((await call("/")).status === 200) return;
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

const results = [];
for (const pump of pumps) {
  for (const route of routes) {
    for (const k of ks) {
      await startDev(pump);
      const path = PATH[route];
      const warm = await call(warmMode === "hello" ? "/hello" : path);
      const burst = await Promise.all(Array.from({ length: k }, () => call(path)));
      callMs = followMs;
      const followRoute = [];
      for (let i = 0; i < FOLLOW; i++) followRoute.push(await call(path));
      const followHello = await call("/hello"); // sync C# only, no timer
      const followInvoke = await call("/async?ms=20"); // async C# via the Recorder-DO route (awaits DO I/O before the managed call)
      await sleep(3000);
      const followLater = await call(path); // same route again after a 3 s pause
      callMs = ms;
      const row = { pump, route, k, warm, burst, followRoute, followHello, followInvoke, followLater };
      results.push(row);
      const s = (r) => r.status;
      console.log(`pump=${pump} route=${route} K=${k}: warm ${s(warm)}; burst [${burst.map(s)}] (${burst.map((r) => r.ms + "ms")}); follow-up [${followRoute.map(s)}]; /hello ${s(followHello)}; /async(recorder route) ${s(followInvoke)}; same route after 3 s ${s(followLater)}`);
      const err = [...burst, ...followRoute].find((r) => r.status !== 200);
      if (err) console.log(`   first failure text: ${err.body}`);
      stopDev();
    }
  }
}
const out = arg("out");
if (out) writeFileSync(out, JSON.stringify({ when: new Date().toISOString(), ms, followMs, warmMode, results }, null, 2) + "\n");
