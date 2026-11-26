// HTTP client for the S10 harness: one curl process per request (so K requests really overlap, and a client abort is a real disconnect).
// Deployed targets send the Access service-token header file via `curl -H @file` (the secret never enters this process or argv).
import { spawn } from "node:child_process";
import { HEADERS_FILE } from "@cfnet/spikes-shared/lib/service-token.mjs";
import { resolveHost } from "@cfnet/spikes-shared/lib/measure.mjs";

export async function makeClient(base) {
  const local = base.startsWith("http://localhost");
  let pin = null;
  const host = new URL(base).host;
  if (!local) pin = await resolveHost(host);
  /** GET path. `abortAfterMs` makes curl give up (client disconnect) after that long. */
  function get(path, { timeoutSec = 30, abortAfterMs, headers: wantHeaders = false } = {}) {
    return new Promise((resolve) => {
      const args = ["-s", "-m", String(abortAfterMs ? abortAfterMs / 1000 : timeoutSec), "-w", "\n__S__%{http_code} %{time_total}", ...(wantHeaders ? ["-D", "-"] : [])];
      if (!local) {
        if (pin) args.push("--resolve", `${host}:443:${pin}`);
        args.push("-H", `@${HEADERS_FILE}`);
      }
      args.push(base + path);
      const t0 = performance.now();
      const c = spawn("curl", args, { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("close", (code) => {
        const i = out.lastIndexOf("\n__S__");
        const [status, total] = (i >= 0 ? out.slice(i + 6) : "0 0").split(" ");
        let body = i >= 0 ? out.slice(0, i) : out;
        let hdrs = null;
        if (wantHeaders) {
          // `-D -` prints every header block (redirects, 100-continue) before the body; keep the last one.
          const blocks = body.split(/\r?\n\r?\n/);
          let k = 0;
          while (k < blocks.length - 1 && /^HTTP\/[\d.]+ \d+/.test(blocks[k + 1] ?? "")) k++;
          const head = /^HTTP\/[\d.]+ \d+/.test(blocks[k] ?? "") ? blocks[k] : "";
          hdrs = {};
          for (const line of head.split(/\r?\n/).slice(1)) { const m = /^([^:]+):\s*(.*)$/.exec(line); if (m) hdrs[m[1].toLowerCase()] = m[2]; }
          body = blocks.slice(k + 1).join("\n\n");
        }
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({ headers: hdrs, status: Number(status), ms: Math.round(Number(total) * 1000) || Math.round(performance.now() - t0), exit: code, json, text: json ? undefined : body.replace(/\s+/g, " ").trim().slice(0, 160) });
      });
    });
  }
  return { get, base, local };
}
