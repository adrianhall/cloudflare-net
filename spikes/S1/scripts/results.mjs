// Writes measurement results to the tracked folder spikes/S1/results/ (build output stays in the ignored out/).
// Results are sanitised: absolute repo paths -> <repo>, home directory -> ~, ANSI colours removed, long `calls` arrays trimmed.
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../../..");

/** @param {string} name file name inside results/ @param {unknown} data JSON-serialisable result */
export function writeResult(name, data) {
  mkdirSync("results", { recursive: true });
  const trimmed = JSON.parse(JSON.stringify(data, (k, v) => (k === "calls" && Array.isArray(v) && v.length > 60 ? [...v.slice(0, 60), { note: `${v.length - 60} more calls trimmed` }] : v)));
  const text = JSON.stringify(trimmed, null, 2)
    .replaceAll(REPO, "<repo>")
    .replaceAll(homedir(), "~")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, "");
  writeFileSync(`results/${name}`, text + "\n");
}
