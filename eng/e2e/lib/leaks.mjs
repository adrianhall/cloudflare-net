// Evidence that a secret value did not leak (ET-SECRETS): the value must be absent from every text and every file the run produced.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** @param {string} path @param {string[]} out */
function collect(path, out) {
  if (!existsSync(path)) return;
  const st = statSync(path);
  if (st.isFile()) {
    if (st.size <= 20 * 1024 * 1024) out.push(path);
    return;
  }

  for (const entry of readdirSync(path)) {
    if (entry === "node_modules" || entry === ".git" || entry === "obj") continue;
    collect(join(path, entry), out);
  }
}

/**
 * Searches files and named texts for a secret value (also its base64 and JSON-escaped forms). Returns where it was found, never the value.
 * @param {string} secret
 * @param {{ paths?: string[], texts?: Record<string, string> }} where
 * @returns {{ checked: number, found: string[] }}
 */
export function findLeaks(secret, { paths = [], texts = {} }) {
  const needles = [secret, Buffer.from(secret).toString("base64"), JSON.stringify(secret).slice(1, -1)];
  const files = /** @type {string[]} */ ([]);
  for (const p of paths) collect(p, files);
  /** @type {string[]} */
  const found = [];
  let checked = 0;
  for (const file of files) {
    checked++;
    const content = readFileSync(file);
    if (needles.some((n) => content.includes(n))) found.push(file);
  }

  for (const [name, text] of Object.entries(texts)) {
    checked++;
    if (needles.some((n) => text.includes(n))) found.push(name);
  }

  return { checked, found };
}
