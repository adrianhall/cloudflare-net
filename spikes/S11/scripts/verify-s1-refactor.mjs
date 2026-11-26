// Evidence that the S11 refactor of S1 (patch table moved into scripts/patches.mjs, `scanPaths()` extracted from cfw-scan) did not change
// S1's behaviour. Stages S1 with the pre-refactor sources and with the current sources for six flag sets (same publish inputs), hashes every
// staged file, and compares the `cfw-scan` text and JSON output. Both sides run from throw-away copies under out/s1-equivalence/ (pre-refactor
// sources via `git archive`; current sources copied from the working tree), so the main checkout's worker/dotnet is never touched.
//   node scripts/verify-s1-refactor.mjs [--pre <rev>]       (default: the parent of the commit that added spikes/S1/scripts/patches.mjs)
// Writes results/s1-refactor-equivalence.json; exit code 1 if anything differs. Local only.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { REPO, ROOT, sanitize } from "./lib.mjs";

const git = (...a) => spawnSync("git", a, { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 28 });
const addCommit = git("log", "--diff-filter=A", "--format=%H", "--", "spikes/S1/scripts/patches.mjs").stdout.trim().split("\n").pop();
const preRev = process.argv.includes("--pre") ? process.argv[process.argv.indexOf("--pre") + 1] : git("rev-parse", `${addCommit}^`).stdout.trim();
const PATHS = ["spikes/S1/scripts", "spikes/S1/worker", "spikes/S1/cfw-scan.allow.json", "spikes/shared/cli"];
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const work = join(ROOT, "out/s1-equivalence");
rmSync(work, { recursive: true, force: true });

// ---- the two source trees ----
const preDir = join(work, "pre"), curDir = join(work, "current");
mkdirSync(preDir, { recursive: true });
const archive = spawnSync("sh", ["-c", `git archive ${preRev} ${PATHS.join(" ")} | tar -x -C '${preDir}'`], { cwd: REPO, encoding: "utf8" });
if (archive.status !== 0) throw new Error(`git archive failed: ${archive.stderr}`);
for (const f of git("ls-files", "-co", "--exclude-standard", "--", ...PATHS).stdout.trim().split("\n").filter(Boolean)) {
  if (!existsSync(join(REPO, f))) continue; // deleted in the working tree
  mkdirSync(dirname(join(curDir, f)), { recursive: true });
  copyFileSync(join(REPO, f), join(curDir, f));
}
const sources = (dir) => Object.fromEntries(["spikes/S1/scripts/stage.mjs", "spikes/S1/scripts/patches.mjs", "spikes/shared/cli/cfw-scan.mjs"].map((f) => [f, existsSync(join(dir, f)) ? sha(readFileSync(join(dir, f))).slice(0, 12) : null]));

// ---- inputs: the publish outputs in the main checkout (read only) ----
const S1 = join(REPO, "spikes/S1");
const inputs = {
  release: join(S1, "dotnet/bin/Release/net11.0/publish"),
  debug: join(S1, "dotnet/bin/Debug/net11.0/publish"),
  webcil: join(S1, "dotnet/out/webcil"),
  icu: join(S1, "dotnet/out/icu"),
};
const SETS = [
  { name: "release (default)", input: "release", flags: ["--config", "Release"] },
  { name: "--audit", input: "release", flags: ["--audit"] },
  { name: "--keep-node-imports --audit", input: "release", flags: ["--keep-node-imports", "--audit"] },
  { name: "--config Debug --raw-runtime", input: "debug", flags: ["--config", "Debug", "--raw-runtime"] },
  { name: "--webcil", input: "webcil", flags: ["--webcil"] },
  { name: "--icu-shard EFIGS", input: "icu", flags: ["--icu-shard", "EFIGS"] },
];

function walk(dir) {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
}

function stageAndScan(root, set) {
  const s1 = join(root, "spikes/S1");
  rmSync(join(s1, "worker/dotnet"), { recursive: true, force: true });
  const stage = spawnSync("node", ["scripts/stage.mjs", "--publish-dir", inputs[set.input], ...set.flags], { cwd: s1, encoding: "utf8" });
  const out = { stageExit: stage.status, stageError: stage.status === 0 ? null : stage.stderr.split("\n").find((l) => /^Error/.test(l)) ?? stage.stderr.slice(-200) };
  if (stage.status !== 0) return out;
  const files = Object.fromEntries(walk(join(s1, "worker/dotnet")).sort().map((f) => [relative(join(s1, "worker/dotnet"), f), sha(readFileSync(f)).slice(0, 16)]));
  const text = spawnSync("node", ["../shared/cli/cfw-scan.mjs", "worker", "--allow-file", "cfw-scan.allow.json"], { cwd: s1, encoding: "utf8" });
  const json = spawnSync("node", ["../shared/cli/cfw-scan.mjs", "worker", "--allow-file", "cfw-scan.allow.json", "--json"], { cwd: s1, encoding: "utf8" });
  return { ...out, fileCount: Object.keys(files).length, files, treeSha: sha(JSON.stringify(files)).slice(0, 16), scanExit: text.status, scanTextSha: sha(text.stdout).slice(0, 16), scanJsonSha: sha(json.stdout).slice(0, 16), scanSummary: text.stdout.trim().split("\n").pop() };
}

const rows = [];
for (const set of SETS) {
  if (!existsSync(inputs[set.input])) { rows.push({ set: set.name, skipped: `input ${set.input} publish output not found` }); continue; }
  const pre = stageAndScan(preDir, set), cur = stageAndScan(curDir, set);
  const equal = pre.stageExit === cur.stageExit && pre.treeSha === cur.treeSha && pre.scanTextSha === cur.scanTextSha && pre.scanJsonSha === cur.scanJsonSha;
  const differing = pre.files && cur.files ? Object.keys({ ...pre.files, ...cur.files }).filter((k) => pre.files[k] !== cur.files[k]) : [];
  rows.push({ set: set.name, flags: set.flags, equal, differingFiles: differing, pre: { ...pre, files: undefined }, current: { ...cur, files: undefined } });
  console.log(`${set.name}: ${equal ? "IDENTICAL" : "DIFFERENT " + differing}  (${cur.fileCount ?? "-"} staged files, tree ${cur.treeSha}, scan: ${cur.scanSummary})`);
}

// ---- S1's own build, re-run on the current tree ----
const build = spawnSync("npm", ["run", "build"], { cwd: S1, encoding: "utf8", maxBuffer: 1 << 28 });
const buildLines = build.stdout.split("\n");
const result = {
  preRefactorRev: preRev, currentRev: git("rev-parse", "HEAD").stdout.trim(),
  currentTreeDirtyForTheseFiles: git("status", "--porcelain", "--", ...PATHS).stdout.trim() !== "",
  sourceHashes: { pre: sources(preDir), current: sources(curDir) },
  sets: rows,
  allEqual: rows.every((r) => r.skipped || r.equal),
  s1NpmRunBuild: { exit: build.status, scanLine: buildLines.find((l) => l.startsWith("cfw-scan:")) ?? null, ok: buildLines.some((l) => l.startsWith("build OK")) },
};
writeFileSync(join(ROOT, "results/s1-refactor-equivalence.json"), sanitize(JSON.stringify(result, null, 2)) + "\n");
console.log(`all identical: ${result.allEqual}; S1 npm run build: exit ${build.status}, ${result.s1NpmRunBuild.scanLine}`);
process.exit(result.allEqual && build.status === 0 ? 0 : 1);
