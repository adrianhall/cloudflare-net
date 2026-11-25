// Shared helpers for spike configs and harness scripts.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SPIKES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const REPO_ROOT = resolve(SPIKES_DIR, "..");
export const ENV_FILE = join(REPO_ROOT, ".env");
export const SECRETS_DIR = join(SPIKES_DIR, ".secrets");
export const SERVICE_TOKEN_NAME = "cfnet-spikes";

/** Loads the repo-root .env into process.env without printing it. Safe to call repeatedly. */
export function loadRepoEnv() {
  if (!process.env.CLOUDFLARE_API_TOKEN && existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
}

/** Hostname for a spike Worker: custom domain `<worker>.<CLOUDFLARE_DOMAIN>` (see spikes/shared/README.md). */
export function spikeHostname(workerName) {
  loadRepoEnv();
  const domain = process.env.CLOUDFLARE_DOMAIN;
  if (!domain) throw new Error("CLOUDFLARE_DOMAIN is not set (expected in the repo-root .env)");
  return `${workerName}.${domain}`;
}

/**
 * The Worker name for a spike. `SPIKE_WORKER` overrides the default so one spike directory can deploy
 * side-by-side variants (e.g. SPIKE_WORKER=cfnet-s1-debug) with their own hostname, Access app and policies.
 */
export function spikeWorkerName(defaultName) {
  const name = process.env.SPIKE_WORKER ?? defaultName;
  if (!/^cfnet-[a-z0-9-]+$/.test(name)) throw new Error(`Worker name must match cfnet-<spike>[-variant], got "${name}"`);
  return name;
}
