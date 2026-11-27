#!/usr/bin/env node
// @ts-check
// cfw-config: turns the build manifest into the generated config fragment and the Worker entry module (spec §9.2, DEC-07, DEC-76, DEC-78).
//   --mode fragment   writes cloudflare.dotnet.ts in the project root (every build, after CoreCompile); with --verify it compares instead
//                     of writing and fails with CFW2009 when the committed file is stale (DEC-38)
//   --mode worker     writes <worker-dir>/worker.mjs from host/worker.template.mjs and the manifest
// The manifest is the JSON between /*cfw-manifest-start*/ and /*cfw-manifest-end*/ in CloudflareManifest.g.cs, found under --manifest-root.
// Usage: node cfw-config.mjs --mode fragment|worker --manifest-root <dir> --project-dir <dir> --worker-dir <dir>
//          [--fragment cloudflare.dotnet.ts] [--template <file>] [--verify]
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { error } from "./diag.mjs";

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    out[key] = key === "verify" || key === "test-hooks" ? true : argv[++i];
  }
  return out;
}

/** @param {string} dir @returns {string | null} path of CloudflareManifest.g.cs, searched recursively in sorted order */
function findManifestFile(dir) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      const found = findManifestFile(path);
      if (found) return found;
    } else if (entry === "CloudflareManifest.g.cs") return path;
  }
  return null;
}

/**
 * Reads the manifest JSON out of the generated C# file.
 * @param {string} file
 */
export function readManifest(file) {
  const text = readFileSync(file, "utf8");
  const start = text.indexOf("/*cfw-manifest-start*/");
  const end = text.indexOf("/*cfw-manifest-end*/");
  if (start < 0 || end < start) throw new Error(`${file}: manifest markers not found`);
  const manifest = JSON.parse(text.slice(start + "/*cfw-manifest-start*/".length, end));
  if (manifest.version !== 1) throw new Error(`${file}: unsupported manifest version ${manifest.version}`);
  return manifest;
}

/** An error of the fragment generator with its CFW2xxx id (printed in the canonical format by the caller). */
class ConfigError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The variable that overrides the deployed name of a declared queue: CFW_QUEUE_<NAME>, the name upper-snake. @param {string} declared */
const queueVariable = (declared) => `CFW_QUEUE_${declared.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;

/**
 * The generated TypeScript that resolves the deployed queue names when the config is loaded: every override is validated (a queue name is 1 to 63 letters, digits and dashes, starting and
 * ending with a letter or digit), two declared queues may not end up with one deployed name, and the host's map is built without ever collapsing an entry.
 * @param {string[]} declared the declared queue names, sorted
 * @returns {string[]} lines
 */
function queueHelpers(declared) {
  return [
    "// A queue's deployed name: CFW_QUEUE_<NAME> (upper-snake) overrides the name in the attributes; the Worker host maps it back (CFW_QUEUES). An override must be a valid queue name",
    "// and no two queues may be deployed under one name (CFW2016).",
    `const declaredQueues: string[] = ${JSON.stringify(declared)};`,
    "const deployedQueues = new Map<string, string>();",
    "for (const declared of declaredQueues) {",
    '  const variable = `CFW_QUEUE_${declared.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;',
    "  const override = process.env[variable];",
    "  const deployed = override ?? declared;",
    "  if (override !== undefined && !/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(override)) {",
    '    throw new Error(`cloudflare.dotnet.ts: error CFW2016: ${variable} is ${JSON.stringify(override)}: a queue name is 1 to 63 letters, digits and dashes and starts and ends with a letter or a digit`);',
    "  }",
    "  for (const [other, name] of deployedQueues) {",
    "    if (name === deployed) throw new Error(`cloudflare.dotnet.ts: error CFW2016: the queues \"${other}\" and \"${declared}\" would both be deployed as \"${deployed}\"`);",
    "  }",
    "  deployedQueues.set(declared, deployed);",
    "}",
    "const queueName = (declared: string): string => deployedQueues.get(declared) ?? declared;",
    "const queueMap = (consumers: string[]): Record<string, string> => {",
    "  const map = new Map<string, string>();",
    "  for (const declared of consumers) {",
    "    const deployed = queueName(declared);",
    "    if (map.has(deployed)) throw new Error(`cloudflare.dotnet.ts: error CFW2016: the deployed queue name \"${deployed}\" is mapped twice`);",
    "    map.set(deployed, declared);",
    "  }",
    "  return Object.fromEntries(map);",
    "};",
    "",
  ];
}

/**
 * Content of cloudflare.dotnet.ts: functions of the worker name (DEC-78). The bindings come from the manifest, sorted by env name:
 * `bindings.d1({ name })` for a D1 database, `bindings.text(default)` for a variable that has a default (a variable without one is the user's to
 * provide in cloudflare.config.ts), `bindings.secret()` for a secret (a declaration only, never a value). HTTP handlers add no exports or triggers;
 * later phases add Durable Objects, Workflows and triggers here.
 * @param {any} manifest
 * @param {string} entrypoint relative path from the project root, starting with ./
 */
export function renderFragment(manifest, entrypoint) {
  /** @type {string[]} */
  const env = [];
  for (const b of [...(manifest.bindings ?? [])].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
    if (b.type === "d1") env.push(`    ${b.name}: bindings.d1({ name: ${JSON.stringify(b.database)} }),`);
    else if (b.type === "var" && b.default !== undefined) env.push(`    ${b.name}: bindings.text(${JSON.stringify(b.default)}),`);
    else if (b.type === "secret") env.push(`    ${b.name}: bindings.secret(),`);
    // cf 1.0.0-rc.5: a KV binding has no name option (only id); the namespace is provisioned by `cf deploy`.
    else if (b.type === "kv") env.push(`    ${b.name}: bindings.kv(),`);
    else if (b.type === "r2") env.push(`    ${b.name}: bindings.r2({ name: ${JSON.stringify(b.bucket)} }),`);
    else if (b.type === "queue") env.push(`    ${b.name}: bindings.queue({ name: queueName(${JSON.stringify(b.queue)}) }),`);
    // A service binding (cf 1.0.0-rc.5, @cloudflare/config `bindings.worker({ worker, exportName?, props? })`): `worker` is the name of the bound Worker; fetch only, no exportName.
    else if (b.type === "service") env.push(`    ${b.name}: bindings.worker({ worker: ${JSON.stringify(b.worker)} }),`);
    else if (b.type === "durableObject") env.push(`    ${b.name}: bindings.durableObject({ worker, exportName: ${JSON.stringify(b.class)} }),`);
    // A workflow binding always names the Worker (DEC-78): the platform workflow name is account-unique, so it is derived from the Worker name.
    else if (b.type === "workflow") {
      const w = (manifest.workflows ?? []).find((/** @type {any} */ x) => x.class === b.class);
      env.push(`    ${b.name}: bindings.workflow({ name: \`\${worker}-${w?.name ?? b.class}\`, worker, exportName: ${JSON.stringify(b.class)} }),`);
    }
  }
  // Durable Object classes: the export (sqlite storage, DEC-47: a rename declares the old name as renamed) per class, sorted.
  /** @type {string[]} */
  const exportLines = [];
  for (const o of [...(manifest.durableObjects ?? [])].sort((x, y) => (x.class < y.class ? -1 : x.class > y.class ? 1 : 0))) {
    if (o.renamedFrom) exportLines.push(`    ${o.renamedFrom}: exports.durableObject({ state: "renamed", renamedTo: ${JSON.stringify(o.class)} }),`);
    exportLines.push(`    ${o.class}: exports.durableObject({ storage: "sqlite", state: "created" }),`);
  }
  // Workflow classes: the export carries the account-unique platform name.
  for (const w of [...(manifest.workflows ?? [])].sort((x, y) => (x.class < y.class ? -1 : x.class > y.class ? 1 : 0))) {
    exportLines.push(`    ${w.class}: exports.workflow({ name: \`\${worker}-${w.name}\` }),`);
  }
  // Triggers: one `scheduled` per distinct cron expression and one `queue` consumer per queue, sorted so the fragment is deterministic.
  /** @type {string[]} */
  const triggerLines = [];
  for (const cron of [...new Set((manifest.scheduled ?? []).map((/** @type {any} */ x) => x.cron))].sort()) triggerLines.push(`    triggers.scheduled({ schedule: ${JSON.stringify(cron)} }),`);
  for (const q of [...(manifest.queues ?? [])].sort((x, y) => (x.queue < y.queue ? -1 : x.queue > y.queue ? 1 : 0))) {
    const options = [`name: queueName(${JSON.stringify(q.queue)})`, `maxBatchSize: ${q.maxBatchSize}`, `maxBatchTimeout: ${q.maxBatchTimeout}`, `maxRetries: ${q.maxRetries}`];
    if (q.deadLetterQueue) options.push(`deadLetterQueue: queueName(${JSON.stringify(q.deadLetterQueue)})`);
    triggerLines.push(`    triggers.queue({ ${options.join(", ")} }),`);
  }
  const queueNames = [...new Set([...(manifest.bindings ?? []).filter((/** @type {any} */ b) => b.type === "queue").map((/** @type {any} */ b) => b.queue), ...(manifest.queues ?? []).flatMap((/** @type {any} */ q) => [q.queue, q.deadLetterQueue].filter(Boolean))])].sort();
  // The deployed name of a queue can differ from the name in the attributes (a per-run queue in a shared account, a staging copy): CFW_QUEUE_<NAME> (the name upper-snake) overrides it. A consumer
  // is dispatched by the name it was declared with, so the host gets the map deployed name -> declared name in the CFW_QUEUES variable. Two declared names that need the same variable
  // are refused at build time (CFW2015); an invalid or empty override and two queues that would be deployed under one name are refused when the config is loaded (CFW2016).
  /** @type {Map<string, string>} */
  const variables = new Map();
  for (const name of queueNames) {
    const variable = queueVariable(name);
    const other = variables.get(variable);
    if (other !== undefined) throw new ConfigError("CFW2015", `the queues "${other}" and "${name}" both use the variable ${variable} for a per-environment name: rename one of them (a queue name is distinguished by letters, digits and dashes, and the variable name folds dashes and underscores together)`);
    variables.set(variable, name);
  }
  const consumerQueues = [...new Set((manifest.queues ?? []).map((/** @type {any} */ q) => q.queue))].sort();
  if (consumerQueues.length) env.push(`    CFW_QUEUES: bindings.text(JSON.stringify(queueMap(${JSON.stringify(consumerQueues)}))),`);
  const imports = [...(env.length ? ["bindings"] : []), ...(exportLines.length ? ["exports"] : []), ...(triggerLines.length ? ["triggers"] : [])];
  const usesWorker = env.some((l) => l.includes("{ worker,") || l.includes("${worker}"));
  const lines = [
    "// <auto-generated by Cloudflare.Workers.Sdk — do not edit>",
    "// Regenerated on every build and committed (DEC-07); a stale copy fails the CI build check CFW2009.",
    ...(imports.length ? [`import { ${imports.join(", ")} } from "cf/config";`] : []),
    "",
    ...(queueNames.length ? queueHelpers(queueNames) : []),
    "export const generated = {",
    `  entrypoint: ${JSON.stringify(entrypoint)},`,
    ...(env.length ? [`  env: (${usesWorker ? "worker" : "_worker"}: string) => ({`, ...env, "  }),"] : ["  env: (_worker: string) => ({}),"]),
    ...(exportLines.length ? [`  exports: (${exportLines.some((l) => l.includes("${worker}")) ? "worker" : "_worker"}: string) => ({`, ...exportLines, "  }),"] : ["  exports: (_worker: string) => ({}),"]),
    ...(triggerLines.length ? ["  triggers: (_worker: string) => [", ...triggerLines, "  ],"] : ["  triggers: (_worker: string): never[] => [],"]),
    "};",
    "",
  ];
  return lines.join("\n").replace(/^\n/, "");
}

/**
 * The generated JS class of a Durable Object (DEC-74): it extends the platform's DurableObject; the constructor only starts the runtime readiness; every event
 * goes through the host (lock, ready promise, lending). The RPC methods have the C# names with a lower-case first letter (or [RpcName]); `cfwRpc` is what .NET
 * stub calls use (JSON in, JSON out, with the caller's logical-call token).
 * @param {any} o a manifest `durableObjects` entry
 */
function renderDurableObject(o) {
  const asyncById = Object.fromEntries(o.rpc.map((/** @type {any} */ m) => [m.id, m.async]));
  const lines = [
    `const ${o.class}Async = ${JSON.stringify(asyncById)};`,
    `export class ${o.class} extends DurableObject {`,
    "  constructor(ctx, env) {",
    "    super(ctx, env);",
    `    this._cfw = doInit(ctx, env, ${o.typeId});`,
    "  }",
    "",
    `  cfwRpc(methodId, argsJson, token) {`,
    `    return doRpcRaw(this._cfw, methodId, ${o.class}Async[methodId] === true, argsJson, token);`,
    "  }",
  ];
  if (o.hasFetch) lines.push("", "  fetch(request) {", "    return doFetch(this._cfw, request);", "  }");
  if (o.hasAlarm) lines.push("", "  alarm(info) {", "    return doAlarm(this._cfw, info);", "  }");
  for (const m of o.rpc) lines.push("", `  ${m.jsName}(...args) {`, `    return doRpc(this._cfw, ${m.id}, ${m.async === true}, args);`, "  }");
  lines.push("}");
  return lines.join("\n");
}

/**
 * The generated JS class of a workflow: it extends the platform's WorkflowEntrypoint and hands every run to the host (DEC-08).
 * @param {any} w a manifest `workflows` entry
 */
function renderWorkflow(w) {
  return [`export class ${w.class} extends WorkflowEntrypoint {`, "  run(event, step) {", `    return workflowRun(this, ${w.typeId}, event, step, NonRetryableError);`, "  }", "}"].join("\n");
}

/**
 * Content of worker.mjs: the template with its placeholders filled from the manifest.
 * @param {string} template
 * @param {any} manifest
 */
export function renderWorker(template, manifest, { testHooks = false } = {}) {
  // Cron and queue handlers are tables the host looks up by event (the cron expression, the queue name). DO and Workflow classes come in later phases.
  const scheduled = (manifest.scheduled ?? []).map((/** @type {any} */ x) => ({ cron: x.cron, index: x.index, async: x.async }));
  const queues = (manifest.queues ?? []).map((/** @type {any} */ x) => ({ queue: x.queue, index: x.index, async: x.async }));
  // A test-hooks build (never deployed: verify-stamp refuses it) answers /__cfw/* itself before the host sees the request.
  const fetchLine = testHooks
    ? "  fetch: (request, env, ctx) => testFetch(request, env) ?? hostFetch(request, env, ctx),"
    : "  fetch: (request, env, ctx) => hostFetch(request, env, ctx),";
  const defaultExport = [
    ...(scheduled.length ? [`const scheduledHandlers = ${JSON.stringify(scheduled)};`] : []),
    ...(queues.length ? [`const queueHandlers = ${JSON.stringify(queues)};`] : []),
    "export default {",
    fetchLine,
    ...(scheduled.length ? ["  scheduled: (event, env, ctx) => hostScheduled(event, env, ctx, scheduledHandlers),"] : []),
    ...(queues.length ? ["  queue: (batch, env, ctx) => hostQueue(batch, env, ctx, queueHandlers),"] : []),
    "};",
  ].join("\n");
  const hostImports = [...(scheduled.length ? ["scheduled as hostScheduled"] : []), ...(queues.length ? ["queue as hostQueue"] : [])];
  const durableObjects = [...(manifest.durableObjects ?? [])].sort((x, y) => x.typeId - y.typeId);
  const doClasses = durableObjects.map(renderDurableObject).join("\n\n");
  const doImports = durableObjects.length ? ['import { DurableObject } from "cloudflare:workers";', 'import { doAlarm, doFetch, doInit, doRpc, doRpcRaw } from "./host-entries.mjs";'] : [];
  const workflows = [...(manifest.workflows ?? [])].sort((x, y) => x.typeId - y.typeId);
  const workflowClasses = workflows.map(renderWorkflow).join("\n\n");
  const workflowImports = workflows.length ? ['import { WorkflowEntrypoint } from "cloudflare:workers";', 'import { NonRetryableError } from "cloudflare:workflows";', 'import { workflowRun } from "./host-entries.mjs";'] : [];
  const importLines = [...doImports, ...workflowImports, ...(hostImports.length ? [`import { ${hostImports.join(", ")} } from "./host-entries.mjs";`] : []), ...(testHooks ? ['import { testFetch } from "./host-test-hooks.mjs";'] : [])].join("\n");
  const replacements = new Map([
    ["/*@cfw:imports*/", importLines],
    ["/*@cfw:do-classes*/", doClasses],
    ["/*@cfw:workflow-classes*/", workflowClasses],
    ["/*@cfw:default-export*/", defaultExport],
  ]);
  let text = template;
  for (const [placeholder, value] of replacements) {
    if (!text.includes(placeholder)) throw new Error(`worker template lacks the ${placeholder} placeholder`);
    text = text.replace(placeholder, value);
  }
  return text.replace(/\n{3,}/g, "\n\n");
}

/** Writes only when the content changed, so file times stay stable for incremental builds. */
function writeIfChanged(path, content) {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return true;
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  const mode = a.mode;
  const projectDir = resolve(String(a["project-dir"] ?? "."));
  const workerDir = resolve(String(a["worker-dir"] ?? join(projectDir, "bin/worker")));
  const manifestFile = findManifestFile(resolve(String(a["manifest-root"] ?? "")));
  // The generator always writes the manifest (an empty one when there are no handlers), so a missing file means the generator did not run
  // for this project (analyzers disabled, EmitCompilerGeneratedFiles off, a wrong path): an error, never an empty Worker (review fix).
  if (!manifestFile) {
    error("CFW2013", `no CloudflareManifest.g.cs under ${resolve(String(a["manifest-root"] ?? ""))}: the Cloudflare.Workers generator did not run for this project (is the Cloudflare.Workers analyzer disabled, or EmitCompilerGeneratedFiles/CompilerGeneratedFilesOutputPath overridden?)`, resolve(String(a["manifest-root"] ?? "")));
    return 1;
  }
  /** @type {any} */
  const manifest = readManifest(manifestFile);

  if (mode === "fragment") {
    const fragmentPath = resolve(projectDir, String(a.fragment ?? "cloudflare.dotnet.ts"));
    const rel = relative(projectDir, join(workerDir, "worker.mjs")).split(sep).join("/");
    /** @type {string} */
    let content;
    try {
      content = renderFragment(manifest, rel.startsWith(".") ? rel : "./" + rel);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      error(e.code, e.message, manifestFile);
      return 1;
    }

    if (a.verify) {
      const current = existsSync(fragmentPath) ? readFileSync(fragmentPath, "utf8") : null;
      if (current !== content) {
        error("CFW2009", `the committed ${relative(projectDir, fragmentPath)} is stale: regenerated content differs. Build locally and commit the updated file.`, fragmentPath);
        return 1;
      }
      return 0;
    }
    writeIfChanged(fragmentPath, content);
    return 0;
  }
  if (mode === "worker") {
    const templatePath = resolve(String(a.template));
    mkdirSync(workerDir, { recursive: true });
    writeIfChanged(join(workerDir, "worker.mjs"), renderWorker(readFileSync(templatePath, "utf8"), manifest, { testHooks: a["test-hooks"] === true }));
    return 0;
  }
  error("CFW2011", "cfw-config: --mode must be fragment or worker");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) process.exit(main());
