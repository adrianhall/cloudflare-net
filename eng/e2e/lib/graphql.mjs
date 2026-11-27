// Minimal GraphQL Analytics API client on the harness's own token path (never reads or logs the token). Endpoint: POST /client/v4/graphql.
import { loadRepoEnv } from "./env.mjs";

/** The error of a missing permission (HTTP 403, or a GraphQL "not authorized" answer): gap work stops on it, it is never worked around. */
export class GraphqlPermissionError extends Error {}

/**
 * Runs one GraphQL query; returns `data`. Throws on HTTP failure and on GraphQL errors (a permission failure as GraphqlPermissionError).
 * @param {string} query @param {Record<string, unknown>} [variables]
 * @returns {Promise<any>}
 */
export async function cfGraphql(query, variables = {}) {
  loadRepoEnv();
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  /** @type {any} */
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const messages = [...(json.errors ?? []), ...(json.messages ?? [])].map((/** @type {any} */ e) => String(e.message ?? e)).join("; ");
  if (res.status === 401 || res.status === 403 || /not authori[sz]ed|permission|does not have access/i.test(messages)) {
    throw new GraphqlPermissionError(`GraphQL analytics: HTTP ${res.status} ${messages || text.slice(0, 200)}`);
  }
  if (!res.ok || (json.errors && json.errors.length)) throw new Error(`GraphQL analytics: HTTP ${res.status} ${messages || text.slice(0, 300)}`);
  return json.data;
}
