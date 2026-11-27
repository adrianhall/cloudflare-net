import { bindings, defineConfig } from "cf/config";
import { generated } from "./cloudflare.dotnet.ts";

// CFW_WORKER_NAME and CFW_WORKER_HOST are optional: a different Worker name (a preview or CI deployment) and a custom domain instead of workers.dev.
const NAME = process.env.CFW_WORKER_NAME ?? "todo-worker";
const HOST = process.env.CFW_WORKER_HOST;

// D1: `cf d1 migrations apply` needs a database ID even for the local simulation, so a local run (`npm run dev`, `npm run migrate:local`) pins one (LOCAL_D1_ID).
// A deployed run sets CFW_D1_ID (the id printed by `cf d1 create`) and optionally CFW_D1_NAME (default "todo-db"); setting only CFW_D1_NAME lets `cf deploy` provision
// the database. Local versus deployed is decided by these variables, never by CFW_WORKER_HOST (which only adds a custom domain).
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b";
const D1_ID = process.env.CFW_D1_ID;
const D1_NAME = process.env.CFW_D1_NAME ?? "todo-db";
const DEPLOYED_D1 = Boolean(D1_ID || process.env.CFW_D1_NAME);

export default defineConfig({
  worker: {
    name: NAME,
    compatibilityDate: "2026-11-17",
    // Keeps the .NET loader on the shell path.
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    entrypoint: generated.entrypoint,
    env: { ...generated.env(NAME), DB: DEPLOYED_D1 ? bindings.d1({ name: D1_NAME, ...(D1_ID ? { id: D1_ID } : {}) }) : bindings.d1({ name: "todo-db", id: LOCAL_D1_ID }) },
    exports: { ...generated.exports(NAME) },
    triggers: [...generated.triggers(NAME)],
    ...(HOST ? { domains: [HOST], workersDev: false, previewUrls: false } : {}),
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
  },
});
