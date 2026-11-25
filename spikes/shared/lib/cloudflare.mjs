// Minimal Cloudflare REST client for the harness. Never logs the token or any secret value.
import { loadRepoEnv } from "./spike.mjs";

export function accountId() {
  loadRepoEnv();
  const id = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!id) throw new Error("CLOUDFLARE_ACCOUNT_ID is not set (expected in the repo-root .env)");
  return id;
}

/** Calls the API and returns the whole JSON envelope (`result`, `result_info`, ...). See cfApi for error handling. */
export async function cfApiRaw(method, path, { body, allow404 = false } = {}) {
  loadRepoEnv();
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 404 && allow404) return null;
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const msgs = (json.errors ?? []).map((e) => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`${method} ${path.split("?")[0]} -> HTTP ${res.status} ${msgs}`);
  }
  return json;
}

/** Calls the API and returns `result`; throws with the API error messages (never the token). Returns null on 404 if `allow404`. */
export async function cfApi(method, path, opts = {}) {
  const json = await cfApiRaw(method, path, opts);
  return json === null ? null : json.result;
}

/**
 * Lists a collection completely: follows `page`/`per_page` using `result_info.total_pages` when the API reports it;
 * for endpoints without `result_info` it keeps fetching while a page comes back full, and stops on a repeated page.
 * Throws if any page fails, so callers can only conclude "not found" from a complete listing.
 * @returns {{items: unknown[], pages: number}}
 */
export async function cfApiList(path, { perPage = 50, maxPages = 200 } = {}) {
  const items = [];
  let previousFirst;
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const json = await cfApiRaw("GET", `${path}${sep}page=${page}&per_page=${perPage}`);
    const batch = json.result ?? [];
    const first = JSON.stringify(batch[0] ?? null);
    if (page > 1 && first === previousFirst) return { items, pages: page - 1 }; // endpoint ignores paging: same page again
    previousFirst = first;
    items.push(...batch);
    const total = json.result_info?.total_pages;
    if (total !== undefined ? page >= total : batch.length < perPage) return { items, pages: page };
  }
  throw new Error(`${path}: more than ${maxPages} pages; refusing to conclude from a partial listing`);
}
