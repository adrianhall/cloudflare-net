// Access configuration for a spike, consumed by `cf-access-policy` via the spike's access.config.ts.
// One self-hosted application + two reusable policies per spike:
//   <worker>-admin    allow        ADMIN_EMAIL (browser login)
//   <worker>-service  non_identity the shared `cfnet-spikes` service token (automated requests)
import { defineAccessConfig } from "@adrianhall/cloudflare-toolkit";
import { loadRepoEnv, spikeHostname } from "./spike.mjs";
import { readTokenFile } from "./service-token.mjs";

export function spikeAccessConfig(workerName) {
  loadRepoEnv();
  const adminEmail = process.env.ADMIN_EMAIL;
  if (!adminEmail) throw new Error("ADMIN_EMAIL is not set (expected in the repo-root .env)");
  const token = readTokenFile();
  if (!token) throw new Error("Service token not provisioned yet: run `spike deploy` (it creates the token before applying Access).");
  const host = spikeHostname(workerName);
  return defineAccessConfig({
    policies: [
      { name: `${workerName}-admin`, decision: "allow", include: [{ email: { email: adminEmail } }], sessionDuration: "24h" },
      { name: `${workerName}-service`, decision: "non_identity", include: [{ service_token: { token_id: token.id } }] },
    ],
    applications: [
      {
        name: workerName,
        domain: host,
        destinations: [{ type: "public", uri: host }],
        sessionDuration: "24h",
        policies: [
          { name: `${workerName}-service`, precedence: 1 },
          { name: `${workerName}-admin`, precedence: 2 },
        ],
      },
    ],
  });
}
