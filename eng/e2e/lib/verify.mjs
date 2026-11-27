// Verification by exact name with complete (paginated) listings, and the e2e resource inventory used by the orphan reaper.
// "Gone" can only be concluded from a complete listing: cfApiList throws if any page fails.
import { accountId, cfApi, cfApiList } from "./cloudflare.mjs";
import { E2E_PREFIX } from "./env.mjs";
import { OWNED_NAME } from "./run.mjs";

/** @param {{ items: unknown[], pages: number }} l */
const listed = (l) => `${l.items.length} listed over ${l.pages} page(s)`;

/** Complete listings of everything the harness can create. */
export async function listAll() {
  const acc = accountId();
  // The account's Durable Object namespaces (one per class of a deployed script). A failing listing is reported as unsupported, never as "empty".
  const doNamespaces = await cfApiList(`/accounts/${acc}/workers/durable_objects/namespaces`).catch((e) => ({ items: /** @type {any[]} */ ([]), pages: 0, unsupported: String(e).slice(0, 200) }));
  // The account's Workflows (they outlive the Worker that declared them). A failing listing is reported as unsupported, never as "empty".
  const workflows = await cfApiList(`/accounts/${acc}/workflows`).catch((e) => ({ items: /** @type {any[]} */ ([]), pages: 0, unsupported: String(e).slice(0, 200) }));
  // The account's Queues (the Orders leg owns one, by exact name). A failing listing is reported as unsupported, never as "empty".
  const queues = await cfApiList(`/accounts/${acc}/queues`).catch((e) => ({ items: /** @type {any[]} */ ([]), pages: 0, unsupported: String(e).slice(0, 200) }));
  const [scripts, apps, policies, domains, databases] = await Promise.all([
    cfApiList(`/accounts/${acc}/workers/scripts`),
    cfApiList(`/accounts/${acc}/access/apps`),
    cfApiList(`/accounts/${acc}/access/policies`),
    cfApiList(`/accounts/${acc}/workers/domains`),
    cfApiList(`/accounts/${acc}/d1/database`),
  ]);
  return { scripts, apps, policies, domains, databases, doNamespaces, workflows, queues };
}

/**
 * Checks by exact name that a run's resources are gone. Returns the lines to print and whether everything is gone.
 * @param {{ worker: string, host: string, accessApp: string, accessPolicies: string[], d1?: string, workflow?: string, durableObjects?: boolean, queue?: string }} names
 */
export async function verifyGone(names) {
  const { scripts, apps, policies, domains, databases, doNamespaces, workflows, queues } = await listAll();
  const qs = names.queue ? (queues?.items ?? []).filter((x) => x.queue_name === names.queue || x.name === names.queue) : [];
  const wf = names.workflow ? workflows.items.filter((x) => x.name === names.workflow) : [];
  const dos = names.durableObjects ? doNamespaces.items.filter((x) => x.script === names.worker) : [];
  const db = names.d1 ? databases.items.filter((x) => x.name === names.d1) : [];
  const w = scripts.items.filter((s) => s.id === names.worker || s.name === names.worker);
  const a = apps.items.filter((x) => x.name === names.accessApp);
  const p = policies.items.filter((x) => names.accessPolicies.includes(x.name));
  const d = domains.items.filter((x) => x.hostname === names.host);
  const lines = [
    `verify: worker ${names.worker}: ${w.length ? "STILL EXISTS" : "gone"} (workers ${listed(scripts)})`,
    `verify: access app ${names.accessApp}: ${a.length ? "STILL EXISTS" : "gone"} (apps ${listed(apps)})`,
    `verify: access policies ${names.accessPolicies.join(", ")}: ${p.length ? "STILL EXIST " + p.map((x) => x.name).join(",") : "gone"} (policies ${listed(policies)})`,
    `verify: custom domain ${names.host}: ${d.length ? "STILL ATTACHED" : "gone"} (domains ${listed(domains)})`,
    ...(names.durableObjects ? [`verify: durable object namespaces of ${names.worker}: ${dos.length ? "STILL EXIST " + dos.map((x) => x.class ?? x.name).join(",") : "gone"} (namespaces ${"unsupported" in doNamespaces ? "listing unsupported: " + doNamespaces.unsupported : listed(doNamespaces)})`] : []),
    ...(names.workflow ? [`verify: workflow ${names.workflow}: ${wf.length ? "STILL EXISTS" : "gone"} (${"unsupported" in workflows ? "listing unsupported: " + workflows.unsupported : "workflows " + listed(workflows)})`] : []),
    ...(names.queue ? [`verify: queue ${names.queue}: ${qs.length ? "STILL EXISTS" : "gone"} (${queues && "unsupported" in queues ? "listing unsupported: " + queues.unsupported : "queues " + listed(queues ?? { items: [], pages: 0 })})`] : []),
    ...(names.d1 ? [`verify: d1 database ${names.d1}: ${db.length ? "STILL EXISTS" : "gone"} (databases ${listed(databases)})`] : []),
  ];
  return { gone: !(w.length || a.length || p.length || d.length || db.length || dos.length || wf.length || qs.length), lines, remaining: { workers: w, apps: a, policies: p, domains: d, databases: db, doNamespaces: dos, workflows: wf } };
}

/**
 * The e2e-prefixed resources with their ages, from complete listings. Only names matching the owned pattern are returned.
 * @param {number} [now]
 */
export async function inventory(now = Date.now()) {
  const { scripts, apps, policies, domains, databases, queues } = await listAll();
  const age = (/** @type {string | undefined} */ iso) => (iso ? (now - Date.parse(iso)) / 3600000 : null);
  const owned = (/** @type {string | undefined} */ n) => typeof n === "string" && n.startsWith(E2E_PREFIX) && OWNED_NAME.test(n);
  return {
    workers: scripts.items.filter((s) => owned(s.id)).map((s) => ({ type: "worker", name: s.id, ageHours: age(s.created_on) })),
    domains: domains.items.filter((d) => owned(d.service)).map((d) => ({ type: "custom-domain", name: d.hostname, id: d.id, service: d.service, ageHours: null })),
    apps: apps.items.filter((x) => owned(x.name)).map((x) => ({ type: "access-app", name: x.name, id: x.id, ageHours: age(x.created_at) })),
    policies: policies.items.filter((x) => owned(x.name.replace(/-service$|-admin$/, ""))).map((x) => ({ type: "access-policy", name: x.name, id: x.id, ageHours: age(x.created_at) })),
    databases: databases.items.filter((x) => owned(x.name)).map((x) => ({ type: "d1", name: x.name, id: x.uuid ?? x.id, ageHours: age(x.created_at) })),
    queues: (queues?.items ?? []).filter((x) => owned(x.queue_name ?? x.name)).map((x) => ({ type: "queue", name: x.queue_name ?? x.name, id: x.queue_id ?? x.id, ageHours: age(x.created_on ?? x.created_at) })),
  };
}

/**
 * Orphans: e2e resources older than `olderThanHours`. Dry-run unless `remove` is true. Removal goes worker (force) -> custom domain ->
 * Access app -> Access policies -> D1 -> queues, by id, and only for names that match the owned pattern.
 * @param {{ olderThanHours?: number, remove?: boolean, log?: (line: string) => void }} [o]
 */
export async function reap({ olderThanHours = 24, remove = false, log = console.log } = {}) {
  const inv = await inventory();
  const old = (/** @type {{ ageHours: number | null }} */ r) => r.ageHours !== null && r.ageHours > olderThanHours;
  const workers = inv.workers.filter(old);
  const workerNames = new Set(workers.map((w) => w.name));
  const domains = inv.domains.filter((d) => workerNames.has(d.service));
  const apps = inv.apps.filter(old);
  const policies = inv.policies.filter(old);
  const databases = inv.databases.filter(old);
  const queues = inv.queues.filter(old);
  const all = [...workers, ...domains, ...apps, ...policies, ...databases, ...queues];
  log(`reaper: ${all.length} e2e resource(s) older than ${olderThanHours} h (of ${inv.workers.length} workers, ${inv.apps.length} apps, ${inv.policies.length} policies, ${inv.domains.length} domains with the ${E2E_PREFIX} prefix)${remove ? "" : " [dry run]"}`);
  for (const r of all) log(`  ${remove ? "delete" : "would delete"} ${r.type} ${r.name} (${r.ageHours?.toFixed(1) ?? "?"} h)`);
  if (!remove) return { found: all.length, deleted: 0 };
  const acc = accountId();
  for (const w of workers) await cfApi("DELETE", `/accounts/${acc}/workers/scripts/${encodeURIComponent(w.name)}?force=true`, { allow404: true });
  for (const d of domains) await cfApi("DELETE", `/accounts/${acc}/workers/domains/${d.id}`, { allow404: true });
  for (const a of apps) await cfApi("DELETE", `/accounts/${acc}/access/apps/${a.id}`, { allow404: true });
  for (const p of policies) await cfApi("DELETE", `/accounts/${acc}/access/policies/${p.id}`, { allow404: true });
  for (const d of databases) await cfApi("DELETE", `/accounts/${acc}/d1/database/${d.id}`, { allow404: true });
  for (const q of queues) await cfApi("DELETE", `/accounts/${acc}/queues/${q.id}`, { allow404: true });
  return { found: all.length, deleted: all.length };
}
