#!/usr/bin/env node
// @ts-check
// cfw-stamp: writes build-info.generated.mjs for a Worker folder (DEC-69); `--check` verifies instead.
// Usage: node cfw-stamp.mjs <workerDir> [--check]
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyStamp, writeStamp } from "./verify-stamp.mjs";

const args = process.argv.slice(2);
const dir = resolve(args.find((a) => !a.startsWith("--")) ?? "bin/worker");
if (fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (args.includes("--check")) {
    const r = verifyStamp(dir);
    (r.ok ? console.log : console.error)(r.ok ? r.message : `cfw-stamp: error CFW2011: ${r.message}`);
    process.exit(r.ok ? 0 : 1);
  }
  console.log(`cfw-stamp: ${dir} ${writeStamp(dir)}`);
}
