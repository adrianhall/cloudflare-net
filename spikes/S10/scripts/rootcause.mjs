// Root-cause traces (local, TRACE=1). Writes results/trace-*.txt.
//   A: pump, K=3 overlapping async calls (200 ms): which request owns Mono's single native timer, and which requests have nothing pending.
//   B: pump, K=4 mixed (2 async + 2 sync) burst, then probes: is a Mono background-job flag left set (a `sched bg` with no `fire`)?
//   C: keepalive, K=3 uneven (20/200/400 ms): per-request heartbeats keep the contexts alive, but the native timer still belongs to the first request.
import { writeFileSync } from "node:fs";
import { startDev, stopDev } from "./devserver.mjs";

const port = 8810;
const get = async (base, p, t = 8000) => {
  const t0 = performance.now();
  try {
    const r = await fetch(base + p, { signal: AbortSignal.timeout(t) });
    const txt = (await r.text()).replace(/\s+/g, " ").trim();
    return { s: r.status, ms: Math.round(performance.now() - t0), b: txt.slice(0, 110) };
  } catch (e) {
    return { s: 0, ms: Math.round(performance.now() - t0), b: String(e).slice(0, 60) };
  }
};

async function scenario(file, title, mode, run) {
  const d = await startDev({ mode, trace: "1", port });
  const lines = [`# ${title}`, `# mode=${mode}, local cf dev, TRACE=1. t = performance.now() ms (epoch based); req w<n> = request id; "-" = no request context (Mono code run from a promise continuation).`, ""];
  try {
    await get(d.base, "/async?ms=20"); // warm: starts the runtime
    await get(d.base, "/trace?clear=1");
    await run(d.base, lines);
    const tr = await (await fetch(d.base + "/trace")).json();
    lines.push("", "## trace events");
    for (const e of tr.events) lines.push(JSON.stringify(e));
  } finally {
    stopDev(d);
  }
  writeFileSync(file, lines.join("\n") + "\n");
  console.log(`wrote ${file}`);
}

await scenario("results/trace-pump-k3.txt", "pump, K=3 overlapping async calls (ms=200)", "pump", async (b, lines) => {
  const rs = await Promise.all([1, 2, 3].map(() => get(b, "/async?ms=200")));
  lines.push("## responses", ...rs.map((r) => `${r.s} ${r.ms} ms ${r.b}`));
  lines.push("## follow-up", JSON.stringify(await get(b, "/async?ms=200")));
});
await scenario("results/trace-pump-mixed-wedge.txt", "pump, K=4 mixed (async 200 ms, sync, async 200 ms, sync) then probes", "pump", async (b, lines) => {
  const rs = await Promise.all([get(b, "/async?ms=200"), get(b, "/sync"), get(b, "/async?ms=200"), get(b, "/sync")]);
  lines.push("## responses", ...rs.map((r) => `${r.s} ${r.ms} ms ${r.b}`));
  for (const w of [0, 1000, 3000]) {
    await new Promise((r) => setTimeout(r, w));
    lines.push(`## probe after ${w} ms: sync ${(await get(b, "/sync", 5000)).s}, async ${(await get(b, "/async?ms=20", 5000)).s}`);
  }
});
await scenario("results/trace-keepalive-uneven.txt", "keepalive, K=3 uneven async (20, 200, 400 ms)", "keepalive", async (b, lines) => {
  const rs = await Promise.all([20, 200, 400].map((ms) => get(b, `/async?ms=${ms}`)));
  lines.push("## responses", ...rs.map((r) => `${r.s} ${r.ms} ms ${r.b}`));
  lines.push("## probe", JSON.stringify(await get(b, "/async?ms=20", 5000)));
});
