// Deployed memory from the GraphQL Analytics API (US-RT-06; IMP-80). `workersInvocationsAdaptive` has, since 2026-06-30, `quantiles { memoryUsageBytesP50 ... P999 }`: V8 isolate
// memory at invocation time (the isolate limit is 128 MB). The dataset covers Workers and Durable Object invocations (the DO dataset `durableObjectsInvocationsAdaptiveGroups` has
// objectId/name dimensions but NO memory quantile, so a DO's memory is read from this dataset by script and `eventType`). Introspected on 2026-11-27, see the worklog.
import { accountId } from "./cloudflare.mjs";
import { cfGraphql } from "./graphql.mjs";

const QUERY = `query MemoryByScript($account: String!, $script: String!, $from: Time!, $to: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      workersInvocationsAdaptive(limit: 1000, filter: { scriptName: $script, datetime_geq: $from, datetime_leq: $to }) {
        dimensions { eventType status }
        sum { requests errors cpuTimeUs wallTime }
        quantiles { memoryUsageBytesP50 memoryUsageBytesP90 memoryUsageBytesP99 memoryUsageBytesP999 cpuTimeP50 cpuTimeP999 }
      }
    }
  }
}`;

/**
 * One poll: the groups (eventType x status) of a script in a window.
 * @param {{ script: string, from: string, to: string }} o ISO timestamps
 * @returns {Promise<{ groups: { eventType: string, status: string, requests: number, errors: number, memoryP50: number, memoryP90: number, memoryP99: number, memoryP999: number, cpuP50: number, cpuP999: number }[], requests: number }>}
 */
export async function queryMemoryOnce({ script, from, to }) {
  const data = await cfGraphql(QUERY, { account: accountId(), script, from, to });
  /** @type {any[]} */
  const rows = data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? [];
  const groups = rows.map((r) => ({
    eventType: String(r.dimensions?.eventType ?? ""),
    status: String(r.dimensions?.status ?? ""),
    requests: Number(r.sum?.requests ?? 0),
    errors: Number(r.sum?.errors ?? 0),
    memoryP50: Number(r.quantiles?.memoryUsageBytesP50 ?? NaN),
    memoryP90: Number(r.quantiles?.memoryUsageBytesP90 ?? NaN),
    memoryP99: Number(r.quantiles?.memoryUsageBytesP99 ?? NaN),
    memoryP999: Number(r.quantiles?.memoryUsageBytesP999 ?? NaN),
    cpuP50: Number(r.quantiles?.cpuTimeP50 ?? NaN),
    cpuP999: Number(r.quantiles?.cpuTimeP999 ?? NaN),
  }));
  return { groups, requests: groups.reduce((a, g) => a + g.requests, 0) };
}

/**
 * Polls until the analytics caught up with the load (at least `expectedRequests` x `minShare` invocations seen and the count stable over two polls) or the bounded wait ends.
 * @param {{ script: string, from: string, to: string, expectedRequests: number, minShare?: number, timeoutMs?: number, pollMs?: number, log?: (l: string) => void }} o
 */
export async function pollMemory({ script, from, to, expectedRequests, minShare = 0.9, timeoutMs = 10 * 60 * 1000, pollMs = 30000, log = () => {} }) {
  const deadline = Date.now() + timeoutMs;
  let last = await queryMemoryOnce({ script, from, to });
  let previous = -1;
  let polls = 1;
  while (Date.now() < deadline) {
    log(`  analytics ${script}: ${last.requests} invocation(s) of ~${expectedRequests} expected (${last.groups.length} group(s))`);
    if (last.requests >= expectedRequests * minShare && last.requests === previous) break;
    previous = last.requests;
    await new Promise((r) => setTimeout(r, pollMs));
    last = await queryMemoryOnce({ script, from, to });
    polls++;
  }
  return { ...last, polls, caughtUp: last.requests >= expectedRequests * minShare };
}
