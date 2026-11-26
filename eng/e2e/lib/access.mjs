// Access-on-deploy (DEC-63): the self-hosted application and its policy are reconciled BEFORE `cf deploy`, with `cf-access-policy` from
// @adrianhall/cloudflare-toolkit. Without them the account's default Access app (deny all) answers error 1050 on a custom domain.
// One policy per run: `<worker>-service` (non_identity, the shared service token). A config file per run is written next to the manifest.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../../lib/proc.mjs";
import { DOTENV_FILE, E2E_DIR, loadRepoEnv } from "./env.mjs";

const ACCESS_POLICY_BIN = join(E2E_DIR, "node_modules/.bin/cf-access-policy");

/**
 * Text of the per-run access config. The token id is not a secret (the secret never appears here).
 * @param {{ worker: string, host: string, accessApp: string, accessPolicies: string[] }} names
 * @param {string} tokenId
 */
export function renderAccessConfig(names, tokenId) {
  const policy = names.accessPolicies[0];
  return `// GENERATED per run by eng/e2e (DEC-63). Do not edit.
import { defineAccessConfig } from "@adrianhall/cloudflare-toolkit";

export default defineAccessConfig({
  policies: [{ name: ${JSON.stringify(policy)}, decision: "non_identity", include: [{ service_token: { token_id: ${JSON.stringify(tokenId)} } }] }],
  applications: [
    {
      name: ${JSON.stringify(names.accessApp)},
      domain: ${JSON.stringify(names.host)},
      destinations: [{ type: "public", uri: ${JSON.stringify(names.host)} }],
      sessionDuration: "24h",
      policies: [{ name: ${JSON.stringify(policy)}, precedence: 1 }],
    },
  ],
});
`;
}

/**
 * Runs `cf-access-policy apply|remove` for a run. The config lives in the run directory (module resolution then finds the toolkit in eng/e2e).
 * @param {"apply" | "remove"} action
 * @param {import("./run.mjs").RunManifest} run
 * @param {string} [tokenId] required for apply and remove (the config references it)
 */
export async function reconcileAccess(action, run, tokenId) {
  loadRepoEnv();
  if (!tokenId) throw new Error("reconcileAccess needs the service token id");
  const configPath = join(run.dir, "access.config.ts");
  writeFileSync(configPath, renderAccessConfig(run.names, tokenId));
  const r = await runCommand(ACCESS_POLICY_BIN, [action, "-c", configPath, "--env-file", DOTENV_FILE, "--yes"], { cwd: run.dir, timeoutMs: 5 * 60 * 1000, env: process.env });
  return { ok: r.code === 0 && !r.timedOut, output: r.output, timedOut: r.timedOut };
}
