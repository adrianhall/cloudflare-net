import { defineConfig } from "cf/config";
import { spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";

// SPIKE_WORKER overrides the Worker name so variants can deploy side by side (cfnet-s9-<variant>).
const NAME = spikeWorkerName("cfnet-s9");

export default defineConfig({
  worker: {
    name: NAME,
    entrypoint: "./worker/index.mjs",
    // Same flags as S1 (DEC-46): keep the .NET loader on the shell path.
    compatibilityDate: "2026-11-17",
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    workersDev: false,
    previewUrls: false,
    domains: [spikeHostname(NAME)],
    // Workers Logs: invocation logs carry the platform CPU time per invocation (the S9 measurement source).
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
  },
});
