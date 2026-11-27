// Paths and environment for the deploy harness. The repo-root dotenv file holds the test-account credentials; it is loaded into
// process.env at run time and never printed or logged.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const E2E_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(E2E_DIR, "../..");
export const DOTENV_FILE = join(REPO_ROOT, ".env");
export const RUNS_DIR = join(E2E_DIR, "runs");
export const RESULTS_DIR = join(E2E_DIR, "results");
export const SAMPLE_DIR = join(REPO_ROOT, "samples/HelloWorker");
export const ORDERS_DIR = join(REPO_ROOT, "samples/Orders");
export const COUNTER_DIR = join(REPO_ROOT, "samples/Counter");
export const ONBOARDING_DIR = join(REPO_ROOT, "samples/Onboarding");

/** Resource names this harness creates all start with this prefix (and only these are ever touched). */
export const E2E_PREFIX = "cfw-e2e-";
/** The Access service token shared with the spikes; it is read, never created, rotated or deleted by the harness. */
export const SERVICE_TOKEN_NAME = "cfnet-spikes";
/** Where the spikes keep the token's client id/secret (git-ignored, mode 0600). */
export const SECRETS_DIR = join(REPO_ROOT, "spikes/.secrets");

/** Loads the repo-root dotenv file into process.env without printing it. Safe to call repeatedly. */
export function loadRepoEnv() {
  if (!process.env.CLOUDFLARE_API_TOKEN && existsSync(DOTENV_FILE)) process.loadEnvFile(DOTENV_FILE);
}

/** @param {string} name */
export function requireEnv(name) {
  loadRepoEnv();
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (expected in the repo-root dotenv file)`);
  return value;
}

/** Custom-domain hostname of an e2e Worker: `<worker>.<CLOUDFLARE_DOMAIN>`. @param {string} worker */
export function hostnameFor(worker) {
  return `${worker}.${requireEnv("CLOUDFLARE_DOMAIN")}`;
}
