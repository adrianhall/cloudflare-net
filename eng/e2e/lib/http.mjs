// HTTPS requests to a freshly created custom domain, with the Access service token. The hostname is resolved through public resolvers and
// the address is pinned (a new hostname is negatively cached by the local resolver for minutes); TLS SNI and the Host header stay the
// hostname. The token goes into request headers from memory only; nothing here prints it.
import { request } from "node:https";

/**
 * @param {{ host: string, ip: string | null, path: string, method?: string, body?: string, extraHeaders?: Record<string, string>, token?: { clientId: string, clientSecret: string } | null, timeoutMs?: number, agent?: import("node:https").Agent }} o
 * @returns {Promise<{ status: number, headers: Record<string, string | string[] | undefined>, body: string, ms: number, ttfbMs: number, location: string | null }>}
 */
export function httpsRequest({ host, ip, path, method = "GET", body, extraHeaders, token = null, timeoutMs = 60000, agent }) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    /** @type {Record<string, string>} */
    const headers = {};
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(body));
    }

    if (extraHeaders) Object.assign(headers, extraHeaders);
    if (token) {
      headers["CF-Access-Client-Id"] = token.clientId;
      headers["CF-Access-Client-Secret"] = token.clientSecret;
    }
    const req = request(
      { host, port: 443, path, method, headers, agent, servername: host, lookup: ip ? (_h, opts, cb) => (opts?.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4)) : undefined, timeout: timeoutMs },
      (res) => {
        const ttfbMs = performance.now() - started;
        const chunks = /** @type {Buffer[]} */ ([]);
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), ms: performance.now() - started, ttfbMs, location: typeof res.headers.location === "string" ? res.headers.location : null }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`timed out after ${timeoutMs} ms: ${method} ${path}`)));
    req.on("error", reject);
    req.end(body);
  });
}

/** Polls until `ok(result)` or the attempts run out; returns the last result. @template T @param {() => Promise<T>} fn @param {(r: T) => boolean} ok */
export async function waitFor(fn, ok, { tries = 30, delayMs = 4000 } = {}) {
  /** @type {any} */
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      last = await fn();
      if (ok(last)) return last;
    } catch (e) {
      last = { error: String(e) };
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return last;
}
