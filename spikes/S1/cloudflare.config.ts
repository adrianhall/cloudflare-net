import { readFileSync, existsSync } from "node:fs";
import { defineConfig } from "cf/config";
import { spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";

// SPIKE_WORKER overrides the Worker name so variants can deploy side by side (e.g. cfnet-s1-debug).
const NAME = spikeWorkerName("cfnet-s1");

// worker/variant.generated.json is written by `npm run build -- --variant <name>`; absent => release defaults.
const variantFile = "worker/variant.generated.json";
const variant: { nodeCompat?: boolean } = existsSync(variantFile) ? JSON.parse(readFileSync(variantFile, "utf8")) : {};

export default defineConfig({
  worker: {
    name: NAME,
    entrypoint: "./worker/index.mjs",
    // DEC-46: compat date >= 2026-11-17. By default Node compat is explicitly off so the .NET loader stays on
    // the shell path; the `nodecompat*` variants drop the flags (compat on by default at this date).
    compatibilityDate: "2026-11-17",
    compatibilityFlags: variant.nodeCompat ? [] : ["no_nodejs_compat", "no_nodejs_compat_v2"],
    // Never expose the Worker outside the Access-protected custom domain.
    workersDev: false,
    previewUrls: false,
    domains: [spikeHostname(NAME)],
  },
});
