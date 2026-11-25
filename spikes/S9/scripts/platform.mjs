// Deployed-measurement helpers for S9: curl through Access with the service token (header file, so the secret never
// appears in argv) and Workers Logs queries for the platform-reported CPU time per invocation.
// Local copy of the approach in spikes/shared/lib/measure.mjs (owned by S2 and not yet committed when S9 was written).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { accountId, cfApiList, cfApiRaw } from "@cfnet/spikes-shared/lib/cloudflare.mjs";
import { HEADERS_FILE } from "@cfnet/spikes-shared/lib/service-token.mjs";

export const median = (v) => pct(v, 50);
export function pct(values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const pos = ((v.length - 1) * p) / 100;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

const RESOLVERS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];

/** IPv4 to pin with curl --resolve (a brand-new custom domain is negatively cached locally), or null. */
export async function resolveHost(host) {
  const tryHost = async (h) => {
    for (const s of RESOLVERS) {
      const r = new Resolver();
      r.setServers([s]);
      const ips = await r.resolve4(h).catch(() => []);
      if (ips.length) return ips[0];
    }
    return null;
  };
  const direct = await tryHost(host);
  if (direct) return direct;
  const domains = await cfApiList(`/accounts/${accountId()}/workers/domains`).then((r) => r.items.map((d) => d.hostname)).catch(() => []);
  for (const sibling of domains.filter((h) => h !== host)) {
    const ip = await tryHost(sibling);
    if (ip) return ip;
  }
  return null;
}

/** One GET; returns {status, json, text, totalMs (curl, external)}. */
export function get(host, ip, path, { maxTimeSec = 120 } = {}) {
  if (!existsSync(HEADERS_FILE)) throw new Error("no service token yet: run `spike deploy` first");
  const args = ["-s", "-m", String(maxTimeSec), "-w", "\n__T__%{http_code} %{time_total}", "-H", `@${HEADERS_FILE}`];
  if (ip) args.push("--resolve", `${host}:443:${ip}`);
  args.push(`https://${host}${path}`);
  const r = spawnSync("curl", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = r.stdout ?? "";
  const i = out.lastIndexOf("\n__T__");
  const text = i >= 0 ? out.slice(0, i) : out;
  const [status, total] = i >= 0 ? out.slice(i + 6).split(" ") : ["0", "0"];
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: Number(status), json, text: json ? undefined : text.slice(0, 300), totalMs: Math.round(Number(total) * 1000) };
}

/** Workers Logs invocation events for one Worker in [from, to] (epoch ms), reduced to what S9 uses. */
export async function queryInvocationEvents(service, from, to, { pageSize = 100, maxPages = 40 } = {}) {
  const out = [];
  let offset;
  for (let page = 0; page < maxPages; page++) {
    const body = {
      queryId: `spike-${service}`,
      view: "events",
      limit: pageSize,
      timeframe: { from, to },
      parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: service }], filterCombination: "and" },
      ...(offset ? { offset } : {}),
    };
    const r = await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body });
    const events = r.result?.events?.events ?? [];
    for (const e of events) {
      const w = e.$workers ?? {};
      out.push({ timestamp: e.timestamp, eventType: w.eventType, rid: w.event?.search?.rid ?? null, outcome: w.outcome, cpuTimeMs: w.cpuTimeMs, wallTimeMs: w.wallTimeMs, scriptVersion: w.scriptVersion?.id ?? null });
    }
    if (events.length < pageSize) break;
    offset = events[events.length - 1].$metadata.id;
  }
  return out;
}
