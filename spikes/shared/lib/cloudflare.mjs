// Minimal Cloudflare REST client for the harness. Never logs the token or any secret value.
import { loadRepoEnv } from "./spike.mjs";

export function accountId() {
  loadRepoEnv();
  const id = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!id) throw new Error("CLOUDFLARE_ACCOUNT_ID is not set (expected in the repo-root .env)");
  return id;
}

/** Calls the API and returns `result`; throws with the API error messages (never the token). Returns null on 404 if `allow404`. */
export async function cfApi(method, path, { body, allow404 = false } = {}) {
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
  return json.result;
}
