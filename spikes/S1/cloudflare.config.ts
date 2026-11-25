import { defineConfig } from "cf/config";
import { spikeHostname } from "@cfnet/spikes-shared/lib/spike.mjs";

const NAME = "cfnet-s1";

export default defineConfig({
  worker: {
    name: NAME,
    entrypoint: "./worker/index.mjs",
    // DEC-46: compat date >= 2026-11-17; Node compat explicitly off so the .NET loader stays on the shell path.
    compatibilityDate: "2026-11-17",
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    // Never expose the Worker outside the Access-protected custom domain.
    workersDev: false,
    previewUrls: false,
    domains: [spikeHostname(NAME)],
  },
});
