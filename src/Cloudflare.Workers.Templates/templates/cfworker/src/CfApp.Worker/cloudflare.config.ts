import { bindings, defineConfig } from "cf/config";
import { generated } from "./cloudflare.dotnet.ts";

// CFW_WORKER_NAME and CFW_WORKER_HOST are optional: a different Worker name (a preview or CI deployment) and a custom domain instead of workers.dev.
const NAME = process.env.CFW_WORKER_NAME ?? "__PACKAGE_NAME__-worker";
const HOST = process.env.CFW_WORKER_HOST;

// Local development with D1: `cf d1 migrations apply` needs a database ID even for the local simulation, so the local run pins one. A deployed run with CFW_WORKER_HOST set
// lets `cf deploy` provision the database ("app-db"); `cf d1 create` and the real ID in CFW_D1_ID is the explicit alternative.
const LOCAL_D1_ID = "7b5f2c0e-1d3a-4f6b-9a8e-0c1d2e3f4a5b";
const D1_ID = process.env.CFW_D1_ID;
const D1_NAME = process.env.CFW_D1_NAME ?? "app-db";

export default defineConfig({
  worker: {
    name: NAME,
    compatibilityDate: "__COMPAT_DATE__",
    // Keeps the .NET loader on the shell path.
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    entrypoint: generated.entrypoint,
    env: { ...generated.env(NAME)__D1_CONFIG__ },
    exports: { ...generated.exports(NAME) },
    triggers: [...generated.triggers(NAME)],
    ...(HOST ? { domains: [HOST], workersDev: false, previewUrls: false } : {}),
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
  },
});

// Referenced only when the project has a D1 binding.
void [bindings, LOCAL_D1_ID, D1_ID, D1_NAME];
