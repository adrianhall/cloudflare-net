import { bindings, defineConfig } from "cf/config";
import { spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
// The fragment import under test (DEC-07/DEC-38): explicit `.ts` extension, resolved by cf's config loader.
import { generated } from "./cloudflare.dotnet.ts";

// SPIKE_WORKER overrides the Worker name so variants deploy side by side (cfnet-s5-<variant>).
const NAME = spikeWorkerName("cfnet-s5");

export default defineConfig({
  worker: {
    name: NAME,
    entrypoint: "./worker/index.mjs",
    compatibilityDate: "2026-11-17",
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    workersDev: false,
    previewUrls: false,
    domains: [spikeHostname(NAME)],
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
    // User-owned config spreads the generated fragment (spec §10 / DEC-07).
    // PUMP selects the DEC-65 timer pump for the with/without experiment (S5_PUMP=off disables it).
    env: { PUMP: bindings.text(process.env.S5_PUMP ?? "on"), ...generated.env(NAME) },
    exports: { ...generated.exports(NAME) },
    triggers: [...generated.triggers(NAME)],
  },
});
