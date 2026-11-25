#!/usr/bin/env node
// spike: deploy / teardown / req / url harness shared by all spikes (S1, S2, S3, S5, S8, S9).
//
//   spike deploy   [spikeDir] [--rotate-token] [--skip-smoke]     (SPIKE_WORKER=cfnet-<spike>-<variant> deploys a side-by-side variant)
//   spike teardown [spikeDir]
//   spike req      [spikeDir] [--noauth] [-X METHOD] [--path /x] [-i]   authenticated request, prints status+headers+body
//   spike url      [spikeDir]                                            prints https://<worker>.<CLOUDFLARE_DOMAIN>
//
// A spike directory contains spike.json ({"worker":"cfnet-<spike>"}), cloudflare.config.ts and
// access.config.ts (see spikes/S1). Why Access is applied first: a Worker on a custom domain with no Access
// application falls under the account's default deny and answers error 1050.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Resolver } from "node:dns/promises";
import { ENV_FILE, loadRepoEnv, spikeHostname, spikeWorkerName } from "../lib/spike.mjs";
import { accountId, cfApi } from "../lib/cloudflare.mjs";
import { HEADERS_FILE, ensureServiceToken, readTokenFile } from "../lib/service-token.mjs";

loadRepoEnv();

const [, , cmd, ...rest] = process.argv;
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const positional = rest.filter((a, i) => !a.startsWith("-") && !(rest[i - 1] && ["-X", "--path"].includes(rest[i - 1])));
const dir = resolve(positional[0] ?? process.cwd());

function spikeInfo() {
  const f = join(dir, "spike.json");
  if (!existsSync(f)) fail(`no spike.json in ${dir}`);
  const worker = spikeWorkerName(JSON.parse(readFileSync(f, "utf8")).worker);
  return { worker, host: spikeHostname(worker) };
}

function fail(msg) {
  console.error(`spike: ${msg}`);
  process.exit(1);
}

/** Runs a command in the spike dir, streaming output. Aborts the script on failure. */
function run(program, args, { allowFail = false } = {}) {
  console.log(`\n$ ${program} ${args.join(" ")}`);
  const r = spawnSync(program, args, { cwd: dir, stdio: "inherit", env: process.env });
  if (r.status !== 0 && !allowFail) fail(`${program} ${args[0]} exited with ${r.status}`);
  return r.status;
}

const accessPolicyBin = resolve(import.meta.dirname, "../node_modules/.bin/cf-access-policy");

/**
 * HTTP request via curl. The hostname is resolved through 1.1.1.1 and pinned with --resolve because a
 * freshly created custom-domain hostname is often negatively cached by the local resolver for minutes.
 * Credentials go through `-H @file` so they never appear in argv or output.
 */
async function curlReq(host, { auth, path = "/", method = "GET", headers = false }) {
  const resolver = new Resolver();
  resolver.setServers(["1.1.1.1"]);
  let ips = await resolver.resolve4(host).catch(() => []);
  if (!ips.length) {
    // 1.1.1.1 still negatively caches the brand-new name. Proxied hostnames in one zone share Cloudflare anycast
    // addresses and are routed by SNI/Host, so borrow the address of any sibling spike hostname that resolves.
    const domain = host.slice(host.indexOf(".") + 1);
    for (const sibling of ["cfnet-s1", "cfnet-s1-var", "cfnet-s1-debug"]) {
      ips = await resolver.resolve4(`${sibling}.${domain}`).catch(() => []);
      if (ips.length) break;
    }
  }
  const args = ["-s", "-m", "30", "-X", method, "-w", "\n__STATUS__%{http_code} %{redirect_url}", ...(headers ? ["-D", "-"] : [])];
  if (ips[0]) args.push("--resolve", `${host}:443:${ips[0]}`);
  if (auth) {
    if (!existsSync(HEADERS_FILE)) fail("no service token yet: run `spike deploy` first");
    args.push("-H", `@${HEADERS_FILE}`);
  }
  args.push(`https://${host}${path}`);
  const started = Date.now();
  const r = spawnSync("curl", args, { encoding: "utf8" });
  const ms = Date.now() - started;
  const out = r.stdout ?? "";
  const i = out.lastIndexOf("\n__STATUS__");
  const [code, ...loc] = (i >= 0 ? out.slice(i + 11) : "0").split(" ");
  return { status: Number(code), ms, location: loc.join(" ") || null, text: i >= 0 ? out.slice(0, i) : out, curlExit: r.status };
}

const status = (host, { auth }) => curlReq(host, { auth });

async function waitFor(fn, ok, { tries = 30, delayMs = 4000 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { last = await fn(); if (ok(last)) return last; } catch (e) { last = { error: String(e) }; }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return last;
}

async function deploy() {
  const { worker, host } = spikeInfo();
  console.log(`== deploy ${worker} -> https://${host}`);
  const tok = await ensureServiceToken({ rotate: flags.has("--rotate-token") });
  console.log(`service token cfnet-spikes: ${tok.created ? "created" : "present"} (id ${tok.id.slice(0, 8)}…, secret stored in spikes/.secrets, not printed)`);
  // 1. Access first: the application + policies exist before the Worker is reachable on the hostname.
  run(accessPolicyBin, ["apply", "-c", "access.config.ts", "--env-file", ENV_FILE, "--yes"]);
  // 2. Worker (cf delegates the build to Wrangler).
  run("cf", ["deploy"]);
  if (flags.has("--skip-smoke")) return console.log("smoke checks skipped (--skip-smoke)");
  // 3. Smoke: unauthenticated must be stopped by *our* Access app; token request must reach the Worker.
  const anon = await waitFor(() => status(host, { auth: false }), (r) => r.status === 302 || r.status === 403);
  console.log(`unauthenticated: HTTP ${anon.status}${anon.location ? " -> " + anon.location.split("?")[0] : ""}`);
  const authed = await waitFor(() => status(host, { auth: true }), (r) => r.status === 200);
  console.log(`service token:   HTTP ${authed.status} in ${authed.ms} ms (first successful request, includes cold start when it is the first) ${authed.text.trim().slice(0, 120)}`);
  const warm = await status(host, { auth: true });
  console.log(`service token (warm repeat): HTTP ${warm.status} in ${warm.ms} ms`);
  if (authed.status !== 200) fail("service-token request did not return 200");
}

async function teardown() {
  const { worker, host } = spikeInfo();
  console.log(`== teardown ${worker}`);
  // Worker first (stops serving), then Access. `cf workers delete` is by exact name.
  run("cf", ["workers", "delete", worker, "--force"], { allowFail: true });
  run(accessPolicyBin, ["remove", "-c", "access.config.ts", "--env-file", ENV_FILE, "--yes"]);
  // Verify by name.
  const acc = accountId();
  const w = await cfApi("GET", `/accounts/${acc}/workers/scripts/${worker}`, { allow404: true }).catch((e) => (String(e).includes("404") ? null : Promise.reject(e)));
  const apps = (await cfApi("GET", `/accounts/${acc}/access/apps`)).filter((a) => a.name === worker);
  const pols = (await cfApi("GET", `/accounts/${acc}/access/policies`)).filter((p) => p.name === `${worker}-admin` || p.name === `${worker}-service`);
  const doms = (await cfApi("GET", `/accounts/${acc}/workers/domains?hostname=${host}`)).filter((d) => d.hostname === host);
  const tok = Boolean(readTokenFile());
  console.log(`verify: worker ${worker}: ${w ? "STILL EXISTS" : "gone"}`);
  console.log(`verify: access app ${worker}: ${apps.length ? "STILL EXISTS" : "gone"}`);
  console.log(`verify: access policies ${worker}-*: ${pols.length ? "STILL EXIST " + pols.map((p) => p.name) : "gone"}`);
  console.log(`verify: custom domain ${host}: ${doms.length ? "STILL ATTACHED" : "gone"}`);
  console.log(`verify: shared service token cfnet-spikes: kept by design (local secret file ${tok ? "present" : "missing"})`);
  if (w || apps.length || pols.length || doms.length) fail("teardown incomplete");
}

async function req() {
  const { host } = spikeInfo();
  const i = rest.indexOf("--path");
  const m = rest.indexOf("-X");
  const r = await curlReq(host, {
    auth: !flags.has("--noauth"),
    path: i >= 0 ? rest[i + 1] : "/",
    method: m >= 0 ? rest[m + 1] : "GET",
    headers: rest.includes("-i"),
  });
  console.log(`HTTP ${r.status}${r.location ? " -> " + r.location.split("?")[0] : ""}`);
  console.log(r.text);
}

const commands = { deploy, teardown, req, url: async () => console.log(`https://${spikeInfo().host}`) };
if (!commands[cmd]) fail("usage: spike <deploy|teardown|req|url> [spikeDir]");
await commands[cmd]();
