import { bindings, defineConfig, exports } from "cf/config";
import { spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";

// SPIKE_WORKER overrides the Worker name so each fix deploys under its own name (cfnet-s10-<mode>).
const NAME = spikeWorkerName("cfnet-s10");

export default defineConfig({
  worker: {
    name: NAME,
    entrypoint: "./worker/index.mjs",
    compatibilityDate: "2026-11-17",
    compatibilityFlags: ["no_nodejs_compat", "no_nodejs_compat_v2"],
    workersDev: false,
    previewUrls: false,
    domains: [spikeHostname(NAME)],
    // S10_MODE selects the host-level fix under test (worker/host.mjs): pump | mutex | mutexpoll | mutexlinger | mutexfifo | mutexfifo-all | keepalive | ctx | gate.
    // S10_TRACE=1 records every Mono timer schedule/clear/fire with the owning request (root-cause evidence).
    env: {
      MODE: bindings.text(process.env.S10_MODE ?? "pump"),
      TRACE: bindings.text(process.env.S10_TRACE ?? "0"),
      // S10_RECYCLE=1: a suspect runtime ends its isolate after the response (S8 JS-allocation trick); off locally (no memory limit to hit).
      RECYCLE: bindings.text(process.env.S10_RECYCLE ?? "0"),
      // S10_SCHEDFB=0: record a refused Mono timeout and rethrow (diagnosis); default 1: fall back to a fake entry that a live context fires (C2 fix)
      SCHEDFB: bindings.text(process.env.S10_SCHEDFB ?? "1"),
      HOST: bindings.durableObject({ worker: NAME, exportName: "Host" }),
    },
    exports: { Host: exports.durableObject({ storage: "sqlite" }) },
  },
});
