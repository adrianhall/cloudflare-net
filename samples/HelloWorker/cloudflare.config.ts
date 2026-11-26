import { defineConfig } from "cf/config";
import { generated } from "./cloudflare.dotnet.ts";

// The worker name and the custom domain can be set from the environment (CFW_WORKER_NAME, CFW_WORKER_HOST): the repository's deploy
// harness (eng/e2e) deploys this sample under a per-run name on a custom domain behind Cloudflare Access. Without them this is the plain
// template shape.
const NAME = process.env.CFW_WORKER_NAME ?? "hello-worker";
const HOST = process.env.CFW_WORKER_HOST;

export default defineConfig({
  worker: {
    name: NAME,
    compatibilityDate: "2026-11-17",
    // Keeps the .NET loader on the shell path (DEC-46).
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    entrypoint: generated.entrypoint,
    env: { ...generated.env(NAME) },
    exports: { ...generated.exports(NAME) },
    triggers: [...generated.triggers(NAME)],
    ...(HOST ? { domains: [HOST], workersDev: false, previewUrls: false } : {}),
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
  },
});
