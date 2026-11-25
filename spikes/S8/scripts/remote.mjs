// Deployed-request helper: a request through Access with the service token (header file, never in argv), returning the
// status, response headers (x-isolate, cf-ray), body text/JSON and curl's external total time. Same interface as lib.mjs `get`.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { loadRepoEnv, spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { resolveHost } from "@cfnet/spikes-shared/lib/measure.mjs";
import { HEADERS_FILE } from "@cfnet/spikes-shared/lib/service-token.mjs";

export async function makeRemote(workerBase = "cfnet-s8") {
  loadRepoEnv();
  const worker = spikeWorkerName(workerBase);
  const host = spikeHostname(worker);
  const ip = await resolveHost(host);
  if (!ip) throw new Error(`cannot resolve ${host}`);
  if (!existsSync(HEADERS_FILE)) throw new Error("no service token yet: run `spike deploy` first");
  let seq = 0;
  const stamp = Date.now().toString(36);
  /** `rid` (query param) lets Workers Logs events be matched to this request; add `rid:false` to skip. */
  const get = async (path, { maxTimeSec = 120, rid = true } = {}) => {
    const id = `${stamp}-${seq++}`;
    const url = `https://${host}${path}${rid ? (path.includes("?") ? "&" : "?") + "rid=" + id : ""}`;
    const args = ["-s", "-m", String(maxTimeSec), "-D", "-", "-w", "\n__T__%{http_code} %{time_total}", "-H", `@${HEADERS_FILE}`, "--resolve", `${host}:443:${ip}`, url];
    const r = spawnSync("curl", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const out = r.stdout ?? "";
    const t = out.lastIndexOf("\n__T__");
    const [status, total] = t >= 0 ? out.slice(t + 6).split(" ") : ["0", "0"];
    const all = t >= 0 ? out.slice(0, t) : out;
    // `-D -` prints header blocks first (possibly several for redirects); the body follows the last blank line of the last block.
    const m = [...all.matchAll(/\r?\n\r?\n/g)];
    let headEnd = -1;
    for (const x of m) { if (/^HTTP\//.test(all.slice(x.index + x[0].length)) ) continue; headEnd = x.index; break; }
    const head = headEnd >= 0 ? all.slice(0, headEnd) : "";
    const text = headEnd >= 0 ? all.slice(headEnd).replace(/^\r?\n\r?\n/, "") : all;
    const header = (n) => new RegExp(`^${n}:\\s*(.*)$`, "im").exec(head)?.[1]?.trim() ?? null;
    let json;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: Number(status), json, text, rid: id, totalMs: Math.round(Number(total) * 1000), isolateHeader: header("x-isolate"), workerIsolateHeader: header("x-worker-isolate"), cfRay: header("cf-ray"), contentType: header("content-type"), curlExit: r.status };
  };
  return { worker, host, ip, get, stamp };
}
