import { bindings, defineConfig, exports } from "cf/config";
import { spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";

// SPIKE_WORKER overrides the Worker name so variants can deploy side by side (cfnet-s2-<variant>).
const NAME = spikeWorkerName("cfnet-s2");
// Workflow names are unique per account: variants get their own so they never touch the primary Worker's workflow.
const WORKFLOW = NAME === "cfnet-s2" ? "s2-order-workflow" : `${NAME}-order-workflow`;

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
    // Second "region" without a second vantage point: S2_PLACEMENT=aws:us-east-1 runs the Worker (and the DOs it creates)
    // near that cloud region (Targeted Placement) while the requests still come from this machine.
    ...(process.env.S2_PLACEMENT ? { placement: { mode: "targeted" as const, region: process.env.S2_PLACEMENT } } : {}),
    // Workers Logs: invocation logs carry CPU time and wall time per invocation (the S2 measurement source).
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 } },
    env: {
      COUNTER: bindings.durableObject({ worker: NAME, exportName: "Counter" }),
      PLAIN: bindings.durableObject({ worker: NAME, exportName: "PlainCounter" }),
      DB: bindings.d1({ name: "cfnet-s2-db" }),
      ORDERS: bindings.workflow({ name: WORKFLOW, worker: NAME, exportName: "OrderWorkflow" }),
    },
    exports: {
      Counter: exports.durableObject({ storage: "sqlite" }),
      PlainCounter: exports.durableObject({ storage: "sqlite" }),
      OrderWorkflow: exports.workflow({ name: WORKFLOW }),
    },
  },
});
