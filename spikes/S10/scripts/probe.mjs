// Manual probe: node scripts/probe.mjs <mode> <k> [route] [ms] -> starts dev with TRACE=1, warms, fires k concurrent, prints results and trace.
import { startDev, stopDev } from "./devserver.mjs";
const [mode = "pump", k = "3", route = "async", ms = "200"] = process.argv.slice(2);
const d = await startDev({ mode, trace: process.env.TR ?? "1", port: 8810 });
try {
  const get = async (p) => { const t = performance.now(); try { const r = await fetch(d.base + p + (p.includes('?') ? (process.env.XQ ?? '') : ''), { signal: AbortSignal.timeout(15000) }); return { s: r.status, ms: Math.round(performance.now() - t), b: (await r.text()).slice(0, 160).trim() }; } catch (e) { return { s: 0, b: String(e) }; } };
  console.log("warm", await get(`/${route}?ms=${ms}&kick=${process.env.KICK ?? 0}`));
  await get("/trace?clear=1");
  const res = await Promise.all(Array.from({ length: Number(k) }, () => get(`/${route}?ms=${ms}`)));
  for (const r of res) console.log(r.s, r.ms + "ms", r.b);
  const tr = await (await fetch(d.base + "/trace")).json();
  for (const e of tr.events) console.log(JSON.stringify(e));
  console.log("followup", await get(`/${route}?ms=${ms}`));
} finally { stopDev(d); }
