// The single Access service token shared by all spikes (`cfnet-spikes`).
// Client id/secret are kept in spikes/.secrets/service-token.json (git-ignored, mode 0600).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { SECRETS_DIR, SERVICE_TOKEN_NAME } from "./spike.mjs";
import { accountId, cfApi } from "./cloudflare.mjs";

export const TOKEN_FILE = join(SECRETS_DIR, "service-token.json");
export const HEADERS_FILE = join(SECRETS_DIR, "access-headers.txt");

export function readTokenFile() {
  return existsSync(TOKEN_FILE) ? JSON.parse(readFileSync(TOKEN_FILE, "utf8")) : null;
}

function writeSecrets(t) {
  mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(TOKEN_FILE, JSON.stringify(t, null, 2), { mode: 0o600 });
  // curl-compatible header file: `curl -H @spikes/.secrets/access-headers.txt <url>` (also for hyperfine).
  writeFileSync(HEADERS_FILE, `CF-Access-Client-Id: ${t.client_id}\nCF-Access-Client-Secret: ${t.client_secret}\n`, { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  chmodSync(HEADERS_FILE, 0o600);
}

/**
 * Runs `cf` against the account using the interactive OAuth profile (`--profile`, default "default").
 * Fallback only: the repo-root .env API token now has "Access: Service Tokens Edit" and is used first; this
 * OAuth login is used when the API answers 403 (an older token without that permission: 403 / code 1010).
 * Output is captured, never printed (it contains the client secret on create).
 */
function cfOAuth(args) {
  const profile = process.env.CFNET_CF_PROFILE ?? "default";
  const r = spawnSync("cf", ["zero-trust", "access", "service-tokens", ...args, "--profile", profile], {
    encoding: "utf8",
    cwd: tmpdir(), // outside the repo so cf does not pick up the .env token
    env: { ...process.env, CLOUDFLARE_API_TOKEN: "" },
  });
  if (r.status !== 0) {
    throw new Error(`cf service-tokens ${args[0]} failed (exit ${r.status}): ${(r.stderr || "").replace(/\s+/g, " ").slice(0, 300)}`);
  }
  return r.stdout;
}

/**
 * Runs `viaApi` (the repo `.env` API token, which needs "Access: Service Tokens Edit"); if the API answers 403
 * (token lacks that permission), runs `viaOAuth` (the developer's `cf auth login` profile) instead. Any other error
 * is rethrown. Exported for tests.
 */
export async function withOAuthFallback(viaApi, viaOAuth) {
  try {
    return await viaApi();
  } catch (e) {
    if (/HTTP 403\b/.test(String(e?.message))) return viaOAuth();
    throw e;
  }
}

const tokensPath = () => `/accounts/${accountId()}/access/service_tokens`;

/** Lists service tokens ({id, name}; never secrets): API token first, OAuth profile on 403. */
export async function listServiceTokenNames() {
  return withOAuthFallback(
    async () => (await cfApi("GET", `${tokensPath()}?per_page=100`)).map((t) => ({ id: t.id, name: t.name })),
    () => {
      const out = cfOAuth(["list"]);
      return JSON.parse(out.slice(out.indexOf("["))).map((t) => ({ id: t.id, name: t.name }));
    },
  );
}

/** Deletes one service token by id: API token first, OAuth profile on 403. */
async function deleteServiceToken(id) {
  await withOAuthFallback(
    () => cfApi("DELETE", `${tokensPath()}/${id}`),
    () => cfOAuth(["delete", id, "--force"]),
  );
}

/** Creates the shared token; returns the JSON payload text with the client secret (API token first, OAuth profile on 403). */
async function createServiceToken() {
  return withOAuthFallback(
    async () => JSON.stringify(await cfApi("POST", tokensPath(), { body: { name: SERVICE_TOKEN_NAME, duration: "8760h" } })),
    () => cfOAuth(["create", "--name", SERVICE_TOKEN_NAME, "--duration", "8760h"]),
  );
}

/** Writes the secrets files from a `cf service-tokens create` JSON payload. Exported for tests/one-offs. */
export function storeCreatedToken(stdout) {
  const t = JSON.parse(stdout);
  const rec = { id: t.id, client_id: t.client_id, client_secret: t.client_secret };
  writeSecrets(rec);
  return rec;
}

/**
 * Ensures the `cfnet-spikes` token exists and the local secrets file matches it.
 * Created if missing. If it exists but the secret is not stored locally, fails unless `rotate` is true,
 * which deletes and re-creates it (only this named token; every spike shares the one secrets file and
 * the Access policies are re-pointed by the next `cf-access-policy apply`).
 * @returns {{id: string, client_id: string, client_secret: string, created: boolean}}
 */
export async function ensureServiceToken({ rotate = false } = {}) {
  const list = await listServiceTokenNames();
  const matches = list.filter((t) => t.name === SERVICE_TOKEN_NAME);
  if (matches.length > 1) throw new Error(`More than one service token named ${SERVICE_TOKEN_NAME}; delete the extras by id with cf first.`);
  const existing = matches[0];
  const local = readTokenFile();
  if (existing && local && local.id === existing.id && !rotate) return { ...local, created: false };
  if (existing && !rotate) {
    throw new Error(`Service token "${SERVICE_TOKEN_NAME}" exists but its secret is not in ${TOKEN_FILE}. Re-run with --rotate-token to delete and re-create it.`);
  }
  if (existing) await deleteServiceToken(existing.id);
  const rec = storeCreatedToken(await createServiceToken());
  return { ...rec, created: true };
}
