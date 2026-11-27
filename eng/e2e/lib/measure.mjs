// Measurement helpers (ported from spikes/shared/lib/measure.mjs). Two kinds of numbers, never mixed: platform-measured CPU/wall
// from Workers Logs, and external timings from the machine that sends the request. In-Worker clocks are useless on a deployed
// Worker (specs/spike-s1-result.md §4c).
import { Resolver } from "node:dns/promises";
import { accountId, cfApiList, cfApiRaw } from "./cloudflare.mjs";

/** Linear-interpolation percentile (R type 7) of a numeric array; `p` in 0..100. NaN for an empty array. @param {number[]} values @param {number} p */
export function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const pos = ((v.length - 1) * p) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

/** {n, min, p50, p95, max, mean} of the finite values. With n around 10, p95 is within one rank of the maximum. @param {number[]} values */
export function summarize(values) {
  const v = values.filter((x) => Number.isFinite(x));
  const r = (/** @type {number} */ x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
  return { n: v.length, min: r(Math.min(...v)), p50: r(percentile(v, 50)), p95: r(percentile(v, 95)), max: r(Math.max(...v)), mean: r(v.reduce((a, b) => a + b, 0) / (v.length || NaN)) };
}

/** Public resolvers tried in order; each can serve a stale NXDOMAIN for a brand-new custom domain. */
export const RESOLVERS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];

/**
 * Resolves a hostname through public resolvers (a new custom domain is negatively cached by the local resolver for minutes). If none
 * answers, falls back to the address of another Workers custom domain in the account (zone-proxied hostnames are routed by SNI/Host).
 * @param {string} host
 * @returns {Promise<string | null>} an IPv4 address to pin, or null
 */
export async function resolveHost(host) {
  const via = async (/** @type {string} */ name) => {
    for (const server of RESOLVERS) {
      const resolver = new Resolver();
      resolver.setServers([server]);
      const ips = await resolver.resolve4(name).catch(() => []);
      if (ips.length) return ips[0];
    }
    return null;
  };
  const direct = await via(host);
  if (direct) return direct;
  const domains = await cfApiList(`/accounts/${accountId()}/workers/domains`).then((r) => r.items.map((d) => d.hostname)).catch(() => []);
  for (const sibling of domains.filter((h) => h !== host)) {
    const ip = await via(sibling);
    if (ip) return ip;
  }
  return null;
}

/** The fields of a Workers Logs invocation event that the harness uses. @param {any} e */
export function reduceEvent(e) {
  const w = e.$workers ?? {};
  return {
    timestamp: e.timestamp,
    requestId: e.$metadata?.requestId,
    rayId: e.$metadata?.rayId ?? null,
    eventType: w.eventType,
    executionModel: w.executionModel,
    scriptVersion: w.scriptVersion?.id ?? null,
    rid: w.event?.search?.rid ?? null,
    durableObjectId: w.durableObjectId ?? null,
    rpcMethod: w.event?.rpcMethod ?? null,
    colo: w.event?.request?.cf?.colo ?? null,
    outcome: w.outcome,
    cpuTimeMs: w.cpuTimeMs,
    wallTimeMs: w.wallTimeMs,
    rawWorkers: w,
  };
}

/**
 * Queries Workers Logs invocation events for one Worker in [from, to] (epoch ms), newest first, following the cursor. Needs a token with
 * Workers Observability read access.
 * @param {string} service the Worker name
 * @param {number} from
 * @param {number} to
 */
export async function queryInvocationEvents(service, from, to, { pageSize = 100, maxPages = 20 } = {}) {
  /** @type {ReturnType<typeof reduceEvent>[]} */
  const out = [];
  let offset;
  for (let page = 0; page < maxPages; page++) {
    const body = {
      queryId: `e2e-${service}`,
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
 * The identity of a failed answer, so that a failure is attributable afterwards (the host's own 503 carries `x-cfw-reason` and a problem+json body; the platform's does not).
 * @param {{ status: number, headers: Record<string, any>, body?: string }} r
 */
export function failureIdentity(r) {
  const header = (/** @type {string} */ name) => (r.headers[name] === undefined ? null : String(r.headers[name]));
  const contentType = header("content-type");
  const body = String(r.body ?? "");
  return {
    status: r.status,
    cfwReason: header("x-cfw-reason"),
    retryAfter: header("retry-after"),
    server: header("server"),
    cfRay: header("cf-ray"),
    contentType,
    problemJson: /^application\/problem\+json/i.test(contentType ?? ""),
    bodyExcerpt: body.slice(0, 160).replace(/\s+/g, " "),
  };
}

/** One line for the log. @param {ReturnType<typeof failureIdentity>} i */
export function describeIdentity(i) {
  return `HTTP ${i.status}, x-cfw-reason ${i.cfwReason ?? "-"}, retry-after ${i.retryAfter ?? "-"}, server ${i.server ?? "?"}, cf-ray ${i.cfRay ?? "-"}, ${i.problemJson ? "host problem+json" : `not problem+json (${i.contentType ?? "no content-type"})`}, body "${i.bodyExcerpt}"`;
}

/**
 * The error events of a Worker's Workers Logs (message and trigger), for a failed run: tells a platform limit (memory, CPU) or a runtime start failure from a host answer.
 * @param {string} service @param {number} from
 */
export async function workersLogErrors(service, from, limit = 12) {
  const body = {
    queryId: `e2e-err-${service}`,
    view: "events",
    limit: 100,
    timeframe: { from: from - 60000, to: Date.now() + 60000 },
    parameters: { filters: [{ key: "$metadata.service", type: "string", operation: "eq", value: service }], filterCombination: "and" },
  };
  const r = await cfApiRaw("POST", `/accounts/${accountId()}/workers/observability/telemetry/query`, { body });
  /** @type {any[]} */
  const events = r.result?.events?.events ?? [];
  const errors = events.filter((e) => e.$metadata?.level === "error" && e.$metadata?.type === "cf-worker").map((e) => ({ trigger: e.$metadata.trigger, message: String(e.$metadata.message ?? "").split("\n")[0].slice(0, 160) }));
  const outcomes = {};
  for (const e of events) {
    const o = e.$workers?.outcome;
    if (o && o !== "ok") /** @type {any} */ (outcomes)[o] = ((/** @type {any} */ (outcomes))[o] ?? 0) + 1;
  }
  return { events: events.length, outcomes, errors: errors.slice(0, limit) };
}
