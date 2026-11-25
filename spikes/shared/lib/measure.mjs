// Measurement helpers shared by the spikes that time deployed Workers (S2, S8, ...).
//
// Two kinds of numbers, never mixed:
//  * platform-measured: CPU time and wall time per invocation from Workers Logs (telemetry query API);
//  * external: curl timings from the machine that sends the request.
// In-Worker clocks are useless: deployed `performance.now()`/`Date.now()` do not advance during CPU work
// (specs/spike-s1-result.md §4c).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { accountId, cfApiList, cfApiRaw } from "./cloudflare.mjs";
import { HEADERS_FILE } from "./service-token.mjs";

/** Linear-interpolation percentile (R type 7) of a numeric array; `p` in 0..100. NaN for an empty array. */
export function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const pos = ((v.length - 1) * p) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

/** {n, min, p50, p95, max, mean} of the finite values. With n around 10, p95 is within one rank of the maximum. */
export function summarize(values) {
  const v = values.filter((x) => Number.isFinite(x));
  const r = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
  return {
    n: v.length,
    min: r(Math.min(...v)),
    p50: r(percentile(v, 50)),
    p95: r(percentile(v, 95)),
    max: r(Math.max(...v)),
    mean: r(v.reduce((a, b) => a + b, 0) / (v.length || NaN)),
  };
}

/** curl `-w` format that prints one JSON object of timings (seconds) after the body. */
export const CURL_WRITE_OUT =
  '\\n__TIMINGS__{"status":%{http_code},"namelookup":%{time_namelookup},"connect":%{time_connect},"appconnect":%{time_appconnect},"pretransfer":%{time_pretransfer},"starttransfer":%{time_starttransfer},"total":%{time_total},"remoteIp":"%{remote_ip}"}';

/** Splits curl output (body + CURL_WRITE_OUT trailer) into the body text and the timings in milliseconds. */
export function parseCurlOutput(out) {
  const i = out.lastIndexOf("\n__TIMINGS__");
  if (i < 0) return { body: out, timings: null };
  const raw = JSON.parse(out.slice(i + "\n__TIMINGS__".length));
  const ms = (s) => Math.round(s * 1000 * 10) / 10;
  const timings = {
    status: raw.status,
    connectMs: ms(raw.connect),
    tlsDoneMs: ms(raw.appconnect),
    ttfbMs: ms(raw.starttransfer),
    totalMs: ms(raw.total),
    // Time from the end of the TLS handshake to the first response byte: Access + Worker, without TCP/TLS setup.
    ttfbAfterTlsMs: ms(raw.starttransfer - raw.appconnect),
    remoteIp: raw.remoteIp,
  };
  return { body: out.slice(0, i), timings };
}

/** Public resolvers tried in order; each can serve a stale NXDOMAIN for a brand-new custom domain (seen: 1.1.1.1 then 8.8.8.8 answering). */
export const RESOLVERS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];

/**
 * Resolves a hostname through public resolvers (a brand-new custom domain is negatively cached by the local
 * resolver for minutes). If none answers, falls back to the address of another Workers custom domain in the
 * account (zone-proxied hostnames are routed by SNI/Host; see spikes/shared/README.md).
 * @returns {Promise<string|null>} an IPv4 address to pin with `curl --resolve`, or null
 */
export async function resolveHost(host) {
  for (const server of RESOLVERS) {
    const resolver = new Resolver();
    resolver.setServers([server]);
    const ips = await resolver.resolve4(host).catch(() => []);
    if (ips.length) return ips[0];
  }
  const domains = await cfApiList(`/accounts/${accountId()}/workers/domains`).then((r) => r.items.map((d) => d.hostname)).catch(() => []);
  for (const sibling of domains.filter((h) => h !== host)) {
    for (const server of RESOLVERS) {
      const resolver = new Resolver();
      resolver.setServers([server]);
      const ips = await resolver.resolve4(sibling).catch(() => []);
      if (ips.length) return ips[0];
    }
  }
  return null;
}

/**
 * One request through curl with the Access service token (header file, so the secret never appears in argv).
 * Returns the body, curl's own timings (external numbers) and the `cf-ray` header.
 */
export function timedCurl(host, ip, path, { headers = [], maxTimeSec = 60 } = {}) {
  if (!existsSync(HEADERS_FILE)) throw new Error("no service token yet: run `spike deploy` first");
  const args = ["-s", "-m", String(maxTimeSec), "-D", "-", "-w", CURL_WRITE_OUT, "-H", `@${HEADERS_FILE}`];
  for (const h of headers) args.push("-H", h);
  if (ip) args.push("--resolve", `${host}:443:${ip}`);
  args.push(`https://${host}${path}`);
  const r = spawnSync("curl", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const { body: withHeaders, timings } = parseCurlOutput(r.stdout ?? "");
  // `-D -` puts the response headers first; split at the first blank line.
  const sep = withHeaders.search(/\r?\n\r?\n/);
  const head = sep >= 0 ? withHeaders.slice(0, sep) : "";
  const body = sep >= 0 ? withHeaders.slice(sep).replace(/^\r?\n\r?\n/, "") : withHeaders;
  const cfRay = /^cf-ray:\s*(\S+)/im.exec(head)?.[1] ?? null;
  return { body, timings, cfRay, curlExit: r.status };
}

/** The fields of a Workers Logs invocation event that the spikes use. */
export function reduceEvent(e) {
  const w = e.$workers ?? {};
  return {
    timestamp: e.timestamp,
    requestId: e.$metadata?.requestId,
    rayId: e.$metadata?.rayId ?? null,
    trigger: e.$metadata?.trigger,
    eventType: w.eventType,
    executionModel: w.executionModel,
    entrypoint: w.entrypoint ?? null,
    durableObjectId: w.durableObjectId ?? null,
    scriptVersion: w.scriptVersion?.id ?? null,
    rid: w.event?.search?.rid ?? null,
    rpcMethods: w.event?.rpcMethods ?? null,
    colo: w.event?.request?.cf?.colo ?? null,
    outcome: w.outcome,
    cpuTimeMs: w.cpuTimeMs,
    wallTimeMs: w.wallTimeMs,
  };
}

/**
 * Queries Workers Logs invocation events for one Worker in [from, to] (epoch ms), newest first, following the
 * cursor. Needs a token with Workers Observability read access (the repo `.env` token has it).
 */
export async function queryInvocationEvents(service, from, to, { pageSize = 100, maxPages = 20 } = {}) {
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
    out.push(...events.map(reduceEvent));
    if (events.length < pageSize) break;
    offset = events[events.length - 1].$metadata.id;
  }
  return out;
}

/**
 * Picks the platform events that belong to one run.
 *  - worker: the stateless `fetch` event whose query string carries the run's `rid`;
 *  - durableObject: for RPC the `jsrpc` event, for fetch the `fetch` event, of the DO with `doId` (a fresh DO name per
 *    run, so the DO id identifies the run). The earliest event wins (the activation).
 */
export function matchRunEvents(events, { rid, doId, mode = "rpc" }) {
  const worker = events.find((e) => e.executionModel === "stateless" && e.eventType === "fetch" && e.rid === rid) ?? null;
  const doEvents = doId
    ? events.filter((e) => e.executionModel === "durableObject" && e.durableObjectId === doId && e.eventType === (mode === "fetch" ? "fetch" : "jsrpc")).sort((a, b) => a.timestamp - b.timestamp)
    : [];
  return { worker, durableObject: doEvents[0] ?? null };
}
