// Evidence hygiene: text written to tracked result files never carries the home directory, the repo root or anything that looks like a token.
import { homedir } from "node:os";
import { REPO_ROOT } from "./env.mjs";

/**
 * @param {string} text
 * @param {{ home?: string, repo?: string }} [o]
 */
export function sanitize(text, { home = homedir(), repo = REPO_ROOT } = {}) {
  let out = text;
  for (const [path, placeholder] of /** @type {[string, string][]} */ ([[repo, "<repo>"], [home, "<home>"]])) {
    if (path && path.length > 1) out = out.split(path).join(placeholder);
  }
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]{12,}/gi, "$1<redacted>")
    .replace(/((?:client[-_]?secret|api[-_]?token|token|secret|authorization|password)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+\/=-]{12,}/gi, "$1<redacted>")
    .replace(/\b[a-f0-9]{32}\.access\b|\b[A-Za-z0-9_-]{40,}\b/g, (m) => (/^[a-z]+$/i.test(m) ? m : "<redacted>"));
}
