// Minimal Cloudflare REST client (ported from spikes/shared/lib/cloudflare.mjs). Never logs the token or any secret value.
import { loadRepoEnv, requireEnv } from "./env.mjs";

export const accountId = () => requireEnv("CLOUDFLARE_ACCOUNT_ID");

/**
 * Calls the API and returns the whole JSON envelope (`result`, `result_info`, ...). Throws with the API error messages on failure.
 * @param {string} method
 * @param {string} path
 * @param {{ body?: unknown, allow404?: boolean }} [opts]
 */
export async function cfApiRaw(method, path, { body, allow404 = false } = {}) {
  loadRepoEnv();
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  if (res.status === 404 && allow404) return null;
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const msgs = (json.errors ?? []).map((/** @type {any} */ e) => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`${method} ${path.split("?")[0]} -> HTTP ${res.status} ${msgs}`);
  }
  return json;
}

/** Calls the API and returns `result`; null on 404 when `allow404`. @param {string} method @param {string} path @param {{ body?: unknown, allow404?: boolean }} [opts] */
export async function cfApi(method, path, opts = {}) {
  const json = await cfApiRaw(method, path, opts);
  return json === null ? null : json.result;
}

/**
 * Lists a collection completely: follows `page`/`per_page` using `result_info.total_pages` when reported; for endpoints without it, keeps
 * fetching while a page comes back full and stops on a repeated page. Throws if any page fails, so callers can only conclude "not found"
 * from a complete listing.
 * @param {string} path
 * @param {{ perPage?: number, maxPages?: number, fetchPage?: (path: string) => Promise<any> }} [o] fetchPage is injectable for tests
 * @returns {Promise<{ items: any[], pages: number }>}
 */
export async function cfApiList(path, { perPage = 50, maxPages = 200, fetchPage = (p) => cfApiRaw("GET", p) } = {}) {
  /** @type {any[]} */
  const items = [];
  let previousFirst;
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const json = await fetchPage(`${path}${sep}page=${page}&per_page=${perPage}`);
    const batch = json.result ?? [];
    const first = JSON.stringify(batch[0] ?? null);
    if (page > 1 && first === previousFirst) return { items, pages: page - 1 }; // the endpoint ignores paging: same page again
    previousFirst = first;
    items.push(...batch);
    const total = json.result_info?.total_pages;
    if (total !== undefined ? page >= total : batch.length < perPage) return { items, pages: page };
  }
  throw new Error(`${path}: more than ${maxPages} pages; refusing to conclude from a partial listing`);
}
