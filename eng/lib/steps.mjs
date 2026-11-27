// Step definitions shared by eng/ci.mjs and eng/test.mjs (DEC-79). Every step has a hard timeout.
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const MIN = 60 * 1000;

/** @param {string} dir @returns {string[]} all .mjs files below dir */
function mjsFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "bin" || entry === "obj") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...mjsFiles(path));
    else if (entry.endsWith(".mjs")) out.push(path);
  }
  return out;
}

/** @typedef {{ name: string, cmd: string, args: string[], cwd: string, timeoutMs: number, env?: Record<string, string>, kind?: "dotnet-test" | "node-test" | "plain" }} Step */

/** CI-0: static checks and the warnings-as-errors build of the shipped projects. */
export function staticSteps() {
  const files = ["src/Cloudflare.Workers.Sdk", "eng", "tests"].flatMap((d) => mjsFiles(join(root, d)));
  return /** @type {Step[]} */ ([
    ...files.map((f) => ({ name: `node --check ${f.slice(root.length + 1)}`, cmd: "node", args: ["--check", f], cwd: root, timeoutMs: MIN })),
    { name: "typecheck: npm ci (eng/typecheck, dev-only TypeScript)", cmd: "npm", args: ["ci", "--silent", "--no-audit", "--no-fund"], cwd: join(root, "eng/typecheck"), timeoutMs: 5 * MIN },
    { name: "typecheck: tsc --noEmit -p eng/typecheck (checkJs over the host and tools)", cmd: "node", args: ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json"], cwd: join(root, "eng/typecheck"), timeoutMs: 5 * MIN },
    { name: "eng helper tests (process groups, registry) and e2e library tests", cmd: "node", args: ["--test", "eng/test/*.test.mjs", "eng/e2e/test/*.test.mjs"], cwd: root, timeoutMs: 5 * MIN, kind: "node-test" },
    ...["Cloudflare.Workers.Generators", "Cloudflare.Workers.CodeFixes", "Cloudflare.Workers", "Cloudflare.Workers.Testing", "Cloudflare.Workers.Sdk"].map((p) => ({
      name: `dotnet build ${p} (warnings as errors)`, cmd: "dotnet", args: ["build", `src/${p}/${p}.csproj`, "-c", "Release", "--nologo", "-warnaserror"], cwd: root, timeoutMs: 10 * MIN,
    })),
  ]);
}

/** CI-1: runtime and generator unit tests. */
export function unitSteps() {
  return /** @type {Step[]} */ ([
    { name: "UT-HTTP-*, CT-FRAME, UT-FETCH: Cloudflare.Workers.Tests", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Cloudflare.Workers.Tests"), timeoutMs: 10 * MIN, kind: "dotnet-test" },
    { name: "UT-ORDERS, UT-PARITY: Orders.Tests (sample on the D1 fake)", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Orders.Tests"), timeoutMs: 10 * MIN, kind: "dotnet-test" },
    { name: "UT-ENV (KV, R2), UT-QUEUE, UT-CRON: Jobs.Tests (sample on the fakes)", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Jobs.Tests"), timeoutMs: 10 * MIN, kind: "dotnet-test" },
    { name: "UT-WF-*: Onboarding.Tests (Workflow sample on the simulator)", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Onboarding.Tests"), timeoutMs: 10 * MIN, kind: "dotnet-test" },
    { name: "UT-DO-*: Counter.Tests (Durable Object sample on the fakes)", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Counter.Tests"), timeoutMs: 10 * MIN, kind: "dotnet-test" },
    { name: "UT-SVC: Services.Tests (service binding sample on the service fake)", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Services.Tests"), timeoutMs: 10 * MIN, kind: "dotnet-test" },
    { name: "GT-*: Cloudflare.Workers.Generators.Tests", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Cloudflare.Workers.Generators.Tests"), timeoutMs: 10 * MIN, kind: "dotnet-test" },
  ]);
}

/** CI-2: pack, then the MSBuild SDK integration tests (MT-SDK-*, MT-LOADER-PATCH, MT-SIZE-GATE, MT-CONFIG-VERIFY). */
export function sdkSteps() {
  return /** @type {Step[]} */ ([
    { name: "pack packages to artifacts/packages", cmd: "node", args: ["eng/pack.mjs"], cwd: root, timeoutMs: 15 * MIN },
    { name: "solution build: dotnet build Cloudflare.Workers.slnx (every project, warnings as errors, against the packed packages)", cmd: "dotnet", args: ["build", "Cloudflare.Workers.slnx", "-warnaserror", "--nologo"], cwd: root, timeoutMs: 20 * MIN },
    { name: "MT-*: Sdk.IntegrationTests (real dotnet publish of fixtures)", cmd: "dotnet", args: ["test", "--nologo"], cwd: join(root, "tests/Sdk.IntegrationTests"), timeoutMs: 40 * MIN, kind: "dotnet-test" },
  ]);
}

/** CI-3: publish HelloWorker and run the workerd tests under `cf dev`. @param {{ bursts?: number }} [o] */
export function workerdSteps(o = {}) {
  return /** @type {Step[]} */ ([
    { name: "dotnet publish samples/HelloWorker (test-hooks build, never deployed)", cmd: "dotnet", args: ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], cwd: join(root, "samples/HelloWorker"), timeoutMs: 15 * MIN },
    { name: "dotnet publish samples/Orders (test-hooks build, never deployed)", cmd: "dotnet", args: ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], cwd: join(root, "samples/Orders"), timeoutMs: 15 * MIN },
    { name: "dotnet publish samples/Jobs (test-hooks build, never deployed)", cmd: "dotnet", args: ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], cwd: join(root, "samples/Jobs"), timeoutMs: 15 * MIN },
    { name: "dotnet publish samples/Counter (test-hooks build, never deployed)", cmd: "dotnet", args: ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], cwd: join(root, "samples/Counter"), timeoutMs: 15 * MIN },
    { name: "dotnet publish samples/Onboarding (test-hooks build, never deployed)", cmd: "dotnet", args: ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], cwd: join(root, "samples/Onboarding"), timeoutMs: 15 * MIN },
    { name: "dotnet publish samples/Services (test-hooks build, never deployed)", cmd: "dotnet", args: ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], cwd: join(root, "samples/Services"), timeoutMs: 15 * MIN },
    { name: "dotnet publish samples/Http (test-hooks build, never deployed)", cmd: "dotnet", args: ["publish", "-c", "Release", "--nologo", "-p:CloudflareTestHooks=true"], cwd: join(root, "samples/Http"), timeoutMs: 15 * MIN },
    { name: "MT-LEDGER: dependency ledger vs the published samples", cmd: "node", args: ["eng/ledger-check.mjs"], cwd: root, timeoutMs: MIN },
    {
      name: "WT-*: Workerd.IntegrationTests (cf dev on a random port)", cmd: "node", args: ["--test", "--test-concurrency=1", "--test-timeout=1200000"], cwd: join(root, "tests/Workerd.IntegrationTests"), timeoutMs: 30 * MIN,
      env: { CFW_BURSTS: String(o.bursts ?? 50) }, kind: "node-test",
    },
    {
      // US-RT-06: linear wasm memory per isolate under the PT-HEAP / PT-MEM profiles; the gate is 64 MiB (IMP-78, a user decision) and a finding above it is reported, never absorbed.
      name: "memory high-water gate (PT-HEAP, PT-MEM): 64 MiB per isolate", cmd: "node", args: ["--test", "--test-concurrency=1", "--test-timeout=3000000", "memory.gate.mjs"], cwd: join(root, "tests/Workerd.IntegrationTests"), timeoutMs: 60 * MIN, kind: "node-test",
    },
  ]);
}

/**
 * CI-4: the template pack (TT-PROJECT, TT-ITEMS, TT-VSCODE, TT-AOT, WT-QUICKSTART). The tests install artifacts/packages/Cloudflare.Workers.Templates into a throw-away template hive,
 * generate projects into temp directories and build, test and publish them against the local feed (CI-2 packs first); they need network access to nuget.org and npm.
 */
export function templateSteps() {
  const dir = join(root, "tests/Templates.Tests");
  return /** @type {Step[]} */ ([
    { name: "TT-ITEMS: item templates added to a fresh project", cmd: "node", args: ["--test", "--test-timeout=1500000", "items.test.mjs"], cwd: dir, timeoutMs: 40 * MIN, kind: "node-test" },
    { name: "TT-PROJECT, TT-VSCODE, TT-AOT: dotnet new cfworker", cmd: "node", args: ["--test", "--test-timeout=2400000", "project.test.mjs"], cwd: dir, timeoutMs: 75 * MIN, kind: "node-test" },
    { name: "MT-AOT-SWITCH: AOT, interpreter, AOT, interpreter publishes in one directory (CFW2017)", cmd: "node", args: ["--test", "--test-timeout=4200000", "aot-switch.test.mjs"], cwd: dir, timeoutMs: 75 * MIN, kind: "node-test" },
    { name: "WT-QUICKSTART: template -> publish -> cf dev -> curl", cmd: "node", args: ["--test", "--test-timeout=1800000", "quickstart.test.mjs"], cwd: dir, timeoutMs: 45 * MIN, kind: "node-test" },
  ]);
}

export const layers = {
  static: staticSteps,
  unit: unitSteps,
  generator: () => unitSteps().slice(6),
  sdk: sdkSteps,
  workerd: workerdSteps,
  templates: templateSteps,
  tools: () => /** @type {Step[]} */ ([{ name: "tool tests (node:test)", cmd: "node", args: ["--test", "--test-timeout=300000", "tests/Sdk.IntegrationTests/tools/scan.test.mjs", "tests/Sdk.IntegrationTests/tools/report-config.test.mjs", "tests/Sdk.IntegrationTests/tools/test-hooks.test.mjs", "tests/Sdk.IntegrationTests/tools/binding-imports.test.mjs", "tests/Sdk.IntegrationTests/tools/d1-shape.test.mjs", "tests/Sdk.IntegrationTests/tools/park.test.mjs", "tests/Sdk.IntegrationTests/tools/lending-token.test.mjs", "tests/Sdk.IntegrationTests/tools/workflow-imports.test.mjs"], cwd: root, timeoutMs: 10 * MIN, kind: "node-test" }]),
};
