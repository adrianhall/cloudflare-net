import { defineConfig } from "cf/config";
import { generated } from "./cloudflare.dotnet.ts";

const NAME = process.env.CFW_WORKER_NAME ?? "http-worker";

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
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
  },
});
