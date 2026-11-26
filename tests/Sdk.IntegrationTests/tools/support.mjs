// Shared helpers of the tool tests.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Standalone runs (node --test) default to the SDK source folder; the C# wrapper passes CFW_TOOLS_DIR explicitly.
export const toolsDir = process.env.CFW_TOOLS_DIR ?? fileURLToPath(new URL("../../../src/Cloudflare.Workers.Sdk/tools", import.meta.url));
export const publishDir = process.env.CFW_PUBLISH_DIR ?? "";
export const workerDir = process.env.CFW_WORKER_DIR ?? "";
export const hostDir = join(toolsDir, "../host");

/** Imports a tool module from the SDK source folder. @param {string} name */
export const tool = (name) => import(pathToFileURL(join(toolsDir, name)).href);

/** Temp directories that are removed after the test. */
export function tempDir(prefix = "cfw-tool-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Copies the real publish output and lets `mutate(read, write)` change files, addressed relative to the publish directory.
 * @param {(edit: (file: string, f: (text: string) => string) => void) => void} mutate
 */
export function mutatedPublish(mutate) {
  const t = tempDir("cfw-publish-");
  const copy = join(t.dir, "publish");
  cpSync(publishDir, copy, { recursive: true });
  mutate((file, f) => {
    const path = join(copy, file);
    writeFileSync(path, f(readFileSync(path, "utf8")));
  });
  return { publishDir: copy, out: join(t.dir, "out"), remove: t.remove };
}

export const FRAMEWORK = "wwwroot/_framework";
/** @param {string} name */
export const fileOf = (name) => (name === "dotnet.js" ? "dotnet.js" : `${FRAMEWORK}/${name}`);
