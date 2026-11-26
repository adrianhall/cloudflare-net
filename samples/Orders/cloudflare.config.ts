import { bindings, defineConfig } from "cf/config";
import { generated } from "./cloudflare.dotnet.ts";

// CFW_WORKER_NAME / CFW_WORKER_HOST let the deploy harness (eng/e2e) deploy under a per-run name on a custom domain behind Access.
const NAME = process.env.CFW_WORKER_NAME ?? "orders-worker";
const HOST = process.env.CFW_WORKER_HOST;

// Local development: `cf d1 migrations apply` needs a database ID even for the local simulation, so the local run pins one (DEC-32). A deployed
// run (CFW_WORKER_HOST set) leaves the ID out and lets `cf deploy` provision the database; `cf d1 create` + the real ID is the explicit alternative.
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b";

// The deploy harness (eng/e2e) creates the database first (to migrate it) and passes its name and id; without them `cf deploy` provisions "app-db".
const D1_ID = process.env.CFW_D1_ID;
const D1_NAME = process.env.CFW_D1_NAME ?? "app-db";

export default defineConfig({
  worker: {
    name: NAME,
    compatibilityDate: "2026-11-17",
    // Keeps the .NET loader on the shell path (DEC-46).
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    entrypoint: generated.entrypoint,
    env: { ...generated.env(NAME), DB: HOST ? bindings.d1({ name: D1_NAME, ...(D1_ID ? { id: D1_ID } : {}) }) : bindings.d1({ name: "app-db", id: LOCAL_D1_ID }) },
    exports: { ...generated.exports(NAME) },
    triggers: [...generated.triggers(NAME)],
    ...(HOST ? { domains: [HOST], workersDev: false, previewUrls: false } : {}),
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
  },
});
