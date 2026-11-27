// Helpers of the template tests (TT-*, WT-QUICKSTART) and of the ET-QUICKSTART leg: install the packed template pack into a throw-away template hive (the user's `dotnet new`
// list is never touched), generate projects into temp directories, run dotnet and npm with hard timeouts. Every child process runs in its own group and is killed by PID.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../eng/lib/proc.mjs";

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
export const feed = join(repoRoot, "artifacts/packages");
export const version = /<CloudflareWorkersVersion>([^<]+)</.exec(readFileSync(join(repoRoot, "Directory.Build.props"), "utf8"))?.[1] ?? "";
export const templatesPack = join(feed, `Cloudflare.Workers.Templates.${version}.nupkg`);
export const MIN = 60 * 1000;

/**
 * The environment of every dotnet child: no node reuse and no build servers, so no process outlives the step and no stale NuGet settings are reused; and the repo-local package
 * cache (artifacts/nuget-cache, from which eng/pack.mjs purges the Cloudflare.Workers packages), so a re-packed SDK is restored and ~/.nuget/packages is neither read nor written.
 */
export const dotnetEnv = { NUGET_PACKAGES: join(repoRoot, "artifacts/nuget-cache"), MSBUILDDISABLENODEREUSE: "1", DOTNET_CLI_USE_MSBUILD_SERVER: "0", DOTNET_NOLOGO: "1", DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1" };

/** A temp directory that is removed by `cleanup()`. @param {string} prefix */
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `cfw-${prefix}-`));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Runs a command with a timeout; the result carries the output.
 * @param {string} cmd @param {string[]} args @param {{ cwd?: string, timeoutMs?: number, env?: Record<string, string> }} [o]
 */
export async function run(cmd, args, { cwd, timeoutMs = 10 * MIN, env } = {}) {
  const r = await runCommand(cmd, args, { cwd, timeoutMs, env: { ...dotnetEnv, ...env } });
  return { ...r, ok: r.code === 0 && !r.timedOut, tail: r.output.split("\n").slice(-40).join("\n") };
}

/** Installs the packed template pack into a new hive; returns the hive path and a `dotnetNew` runner. */
export async function installTemplates() {
  if (!existsSync(templatesPack)) throw new Error(`${templatesPack} is missing: run \`node eng/pack.mjs\` first`);
  const hive = tempDir("hive");
  const r = await run("dotnet", ["new", "install", templatesPack, "--debug:custom-hive", hive.dir], { cwd: hive.dir, timeoutMs: 5 * MIN });
  if (!r.ok) throw new Error(`dotnet new install failed:\n${r.tail}`);
  return {
    hive: hive.dir,
    cleanup: hive.cleanup,
    /** @param {string[]} args @param {string} cwd */
    dotnetNew: async (args, cwd) => {
      const r = await run("dotnet", ["new", ...args, "--debug:custom-hive", hive.dir], { cwd, timeoutMs: 5 * MIN });
      // With scripts not allowed the npm post action is reported as failed (exit code 105) although the template was created and restored: that is the expected outcome here.
      const created = /was created successfully/.test(r.output) && !/Restore failed/.test(r.output);
      return { ...r, ok: r.ok || (r.code === 105 && created && !r.timedOut) };
    },
  };
}

/**
 * Generates a cfworker project named `name` below `parent` (restoring from the local feed).
 * @param {Awaited<ReturnType<typeof installTemplates>>} templates @param {string} parent @param {string} name @param {string[]} [flags]
 */
export async function newProject(templates, parent, name, flags = []) {
  const r = await templates.dotnetNew(["cfworker", "-n", name, "--local-feed", feed, "--allow-scripts", "no", ...flags], parent);
  if (!r.ok) throw new Error(`dotnet new cfworker failed:\n${r.tail}`);
  const root = join(parent, name);
  return { root, worker: join(root, "src", `${name}.Worker`), tests: join(root, "tests", `${name}.Tests`), name };
}

/** Every file below `dir` (relative paths, forward slashes, sorted), without bin, obj, node_modules and .git. @param {string} dir @returns {string[]} */
export function listFiles(dir) {
  /** @type {string[]} */
  const out = [];
  const walk = (/** @type {string} */ d) => {
    for (const entry of readdirSync(d)) {
      if (["bin", "obj", "node_modules", ".git", "TestResults"].includes(entry)) continue;
      const p = join(d, entry);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split("\\").join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

/** Copies a generated project without its build output, for a test that changes it. @param {string} from @param {string} to */
export function copyProject(from, to) {
  mkdirSync(to, { recursive: true });
  cpSync(from, to, { recursive: true, filter: (src) => !/[\\/](bin|obj|node_modules|TestResults)$/.test(src) });
}

/** `dotnet build -warnaserror` of a generated project. @param {string} root */
export const build = (root) => run("dotnet", ["build", "--nologo", "--disable-build-servers", "-p:UseSharedCompilation=false", "-warnaserror"], { cwd: root, timeoutMs: 15 * MIN });

/** `dotnet test --no-build` of a generated project (MTP: the build flags do not apply). @param {string} root */
export const test = (root) => run("dotnet", ["test", "--no-build"], { cwd: root, timeoutMs: 15 * MIN });

/** `dotnet publish -c Release` of a Worker project. @param {string} worker @param {string[]} [extra] @param {number} [timeoutMs] */
export const publish = (worker, extra = [], timeoutMs = 20 * MIN) =>
  run("dotnet", ["publish", "-c", "Release", "--nologo", "--disable-build-servers", "-p:UseSharedCompilation=false", "-warnaserror", ...extra], { cwd: worker, timeoutMs });

/** Whether the wasm-tools workload is installed. */
export async function hasWasmTools() {
  const r = await run("dotnet", ["workload", "list"], { timeoutMs: 2 * MIN });
  return /wasm-tools/.test(r.output);
}
