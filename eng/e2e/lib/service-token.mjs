// The shared Access service token `cfnet-spikes`. Unlike the spike harness this one only READS it: the token is shared with
// the spikes, so creating, rotating or deleting it is out of scope (spikes/shared/cli/spike.mjs does that, explicitly).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SECRETS_DIR, SERVICE_TOKEN_NAME } from "./env.mjs";
import { accountId, cfApiList } from "./cloudflare.mjs";

export const TOKEN_FILE = join(SECRETS_DIR, "service-token.json");

/** The stored token record ({ id, client_id, client_secret }) or null. The secret is only ever put into request headers. */
export function readTokenFile() {
  return existsSync(TOKEN_FILE) ? JSON.parse(readFileSync(TOKEN_FILE, "utf8")) : null;
}

/** Lists service tokens (id and name only; never secrets). Complete, paginated. */
export async function listServiceTokenNames() {
  const { items } = await cfApiList(`/accounts/${accountId()}/access/service_tokens`, { perPage: 100 });
  return items.map((t) => ({ id: t.id, name: t.name }));
}

/**
 * Confirms the shared token exists remotely, exactly once, and that the local secret file matches its id.
 * @returns {Promise<{ id: string, clientId: string, clientSecret: string }>}
 */
export async function requireServiceToken() {
  const remote = (await listServiceTokenNames()).filter((t) => t.name === SERVICE_TOKEN_NAME);
  if (remote.length !== 1) throw new Error(`expected exactly one service token named ${SERVICE_TOKEN_NAME}, found ${remote.length}`);
  const local = readTokenFile();
  if (!local || local.id !== remote[0].id) {
    throw new Error(`the stored secret for ${SERVICE_TOKEN_NAME} is missing or does not match the account's token; run the spikes harness (spikes/shared) to provision it. The e2e harness never creates or rotates it.`);
  }
  return { id: local.id, clientId: local.client_id, clientSecret: local.client_secret };
}
