// Run identity and the run manifest. Every resource name derives from the run id; the manifest records every resource the run intends to
// create or has created, so teardown touches only those, and a crashed run can still be torn down by its id.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_PREFIX, RUNS_DIR, hostnameFor } from "./env.mjs";

/** A short, sortable id: base-36 seconds since 2026-01-01 plus two random characters, e.g. `a3k9x2qz` (8 chars, [a-z0-9]). */
export function newRunId(now = Date.now(), random = Math.random) {
  const seconds = Math.floor((now - Date.UTC(2026, 0, 1)) / 1000);
  const suffix = Array.from({ length: 2 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(random() * 36)]).join("");
  return seconds.toString(36).padStart(6, "0") + suffix;
}

/** `cfw-e2e-<runid>-<suffix>` (spec §14.9). @param {string} runId @param {string} suffix */
export const workerNameFor = (runId, suffix = "hello") => `${E2E_PREFIX}${runId}-${suffix}`;

/** The queue of the Orders sample, fixed by its attributes (see `namesFor`). */
export const ORDERS_QUEUE = "order-events";

/** Only names of this shape are ever deleted by the harness. */
export const OWNED_NAME = /^cfw-e2e-[a-z0-9]{8}-[a-z0-9-]+$/;

/**
 * All names a run uses. The `orders` scenario also owns a D1 database named `cfw-e2e-<runid>-db`, the Workflow `<worker>-order-workflow`, its Durable Object namespace (verified by script)
 * and the Queue `order-events`: the queue name is fixed by `[QueueProducer("order-events")]` / `[QueueConsumer(...)]` (the batch is dispatched by queue name, so it cannot be renamed
 * per run). It is therefore NOT an e2e-prefixed name: the leg refuses to start when the account already has a queue of that name, and teardown deletes only a queue the leg recorded.
 * @param {string} runId @param {(w: string) => string} [host] @param {"hello" | "orders" | "counter" | string} [scenario] any other name (counter, spike, perfdo, …) is a Durable Object leg: its namespaces are verified gone
 * @returns {{ runId: string, worker: string, host: string, accessApp: string, accessPolicies: string[], d1?: string, workflow?: string, durableObjects?: boolean, queue?: string }}
 */
export function namesFor(runId, host = hostnameFor, scenario = "hello") {
  const worker = workerNameFor(runId, scenario);
  return { runId, worker, host: host(worker), accessApp: worker, accessPolicies: [`${worker}-service`], ...(scenario === "orders" ? { d1: `${E2E_PREFIX}${runId}-db`, workflow: `${worker}-order-workflow`, queue: ORDERS_QUEUE, durableObjects: true } : {}), ...(scenario === "wf" ? { workflow: `${worker}-onboarding-workflow` } : {}), ...(scenario !== "hello" && scenario !== "orders" && scenario !== "wf" ? { durableObjects: true } : {}) };
}

/**
 * @typedef {"worker" | "custom-domain" | "access-app" | "access-policy" | "d1" | "workflow" | "queue"} ResourceType
 * @typedef {{ type: ResourceType, name: string, state: "planned" | "created" | "deleted", at: string }} ResourceRecord
 */

export class RunManifest {
  /** @param {string} runId @param {ReturnType<typeof namesFor>} names @param {string} dir */
  constructor(runId, names, dir) {
    this.runId = runId;
    this.names = names;
    this.dir = dir;
    this.file = join(dir, "manifest.json");
    /** @type {ResourceRecord[]} */
    this.resources = [];
    /** @type {{ at: string, step: string, data?: unknown }[]} */
    this.steps = [];
    this.createdAt = new Date().toISOString();
  }

  /** Creates the manifest directory and file for a new run. @param {string} runId */
  static create(runId, runsDir = RUNS_DIR, names = namesFor(runId)) {
    const dir = join(runsDir, runId);
    mkdirSync(dir, { recursive: true });
    const m = new RunManifest(runId, names, dir);
    m.save();
    return m;
  }

  /** @param {string} runId */
  static load(runId, runsDir = RUNS_DIR, names = undefined) {
    const dir = join(runsDir, runId);
    const file = join(dir, "manifest.json");
    if (!existsSync(file)) throw new Error(`no run manifest for ${runId} in ${runsDir}`);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    // The names the run was created with (hello and orders runs differ); a manifest without them is a hello run.
    const m = new RunManifest(runId, names ?? raw.names ?? namesFor(runId), dir);
    m.resources = raw.resources ?? [];
    m.steps = raw.steps ?? [];
    m.createdAt = raw.createdAt;
    return m;
  }

  /** Lists run ids that have a manifest. */
  static list(runsDir = RUNS_DIR) {
    return existsSync(runsDir) ? readdirSync(runsDir).filter((d) => existsSync(join(runsDir, d, "manifest.json"))).sort() : [];
  }

  /** Records the state of a resource, before (`planned`) and after (`created`, `deleted`) acting on it. @param {ResourceType} type @param {string} name @param {ResourceRecord["state"]} state */
  record(type, name, state) {
    const existing = this.resources.find((r) => r.type === type && r.name === name);
    if (existing) {
      existing.state = state;
      existing.at = new Date().toISOString();
    } else this.resources.push({ type, name, state, at: new Date().toISOString() });
    this.save();
  }

  /** @param {string} step @param {unknown} [data] */
  note(step, data) {
    this.steps.push({ at: new Date().toISOString(), step, data });
    this.save();
  }

  /** Resources that were planned or created and not yet deleted. */
  get live() {
    return this.resources.filter((r) => r.state !== "deleted");
  }

  save() {
    writeFileSync(this.file, JSON.stringify({ runId: this.runId, createdAt: this.createdAt, names: this.names, resources: this.resources, steps: this.steps }, null, 2) + "\n");
  }
}
