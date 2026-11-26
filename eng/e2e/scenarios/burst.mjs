// Deployed WT-ASYNC-PAR smoke (DEC-69, spec §14.7): bursts of K simultaneous async requests (`/delay/50`) against the deployed Worker.
// Success = every request answers 200 with the right body. Co-location (all K on one isolate) is read from the x-isolate header; within
// one isolate the handler start counters of a burst must be consecutive and distinct (the lock served the calls one at a time).
import { Agent } from "node:https";
import { httpsRequest } from "../lib/http.mjs";
import { resolveHost } from "../lib/measure.mjs";

/**
 * @param {{ names: { host: string }, token: { clientId: string, clientSecret: string }, ks?: number[], bursts?: number, delayMs?: number, log?: (l: string) => void }} o
 */
export async function deployedBursts({ names, token, ks = [8, 16], bursts = 50, delayMs = 50, log = console.log }) {
  const host = names.host;
  const ip = await resolveHost(host);
  const stamp = Date.now().toString(36);
  /** @type {any[]} */
  const cells = [];
  for (const k of ks) {
    const agent = new Agent({ keepAlive: true, maxSockets: k });
    let failures = 0;
    let colocated = 0;
    let orderViolations = 0;
    let maxIsolatesInBurst = 0;
    const failureSamples = [];
    const isolates = new Set();
    for (let b = 0; b < bursts; b++) {
      const replies = await Promise.all(
        Array.from({ length: k }, (_, i) =>
          httpsRequest({ host, ip, path: `/delay/${delayMs}?rid=burst-${stamp}-${k}-${b}-${i}`, token, timeoutMs: 60000, agent }).catch((e) => ({ status: 0, body: String(e), headers: {}, ms: NaN, ttfbMs: NaN, location: null })),
        ),
      );
      const bad = replies.filter((r) => r.status !== 200 || r.body !== `delayed ${delayMs} ms`);
      failures += bad.length;
      for (const r of bad) if (failureSamples.length < 5) failureSamples.push({ burst: b, status: r.status, body: String(r.body).slice(0, 120) });
      /** @type {Map<string, number[]>} */
      const byIsolate = new Map();
      for (const r of replies.filter((x) => x.status === 200)) {
        const iso = String(r.headers["x-isolate"] ?? "?");
        isolates.add(iso);
        byIsolate.set(iso, [...(byIsolate.get(iso) ?? []), Number(r.headers["x-start-order"])]);
      }
      if (byIsolate.size === 1) colocated++;
      maxIsolatesInBurst = Math.max(maxIsolatesInBurst, byIsolate.size);
      for (const orders of byIsolate.values()) {
        const sorted = [...orders].sort((x, y) => x - y);
        if (new Set(sorted).size !== sorted.length || sorted.some((v, i) => i > 0 && v !== sorted[i - 1] + 1)) orderViolations++;
      }
    }
    agent.destroy();
    log(`deployed burst K=${k}: ${bursts} bursts, ${failures} failed request(s), ${colocated}/${bursts} bursts fully co-located on one isolate, ${isolates.size} distinct isolates, order violations ${orderViolations}`);
    cells.push({ k, bursts, requests: k * bursts, failures, colocatedBursts: colocated, distinctIsolates: isolates.size, maxIsolatesInOneBurst: maxIsolatesInBurst, startOrderViolations: orderViolations, failureSamples });
  }
  return { scenario: "WT-ASYNC-PAR deployed smoke (/delay/50)", delayMs, cells, ok: cells.every((c) => c.failures === 0) };
}
