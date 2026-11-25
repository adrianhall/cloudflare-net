// Stand-in for the SDK-generated fragment (DEC-07 / DEC-38). In the product this file is regenerated on every
// build and committed; here it is hand-written, with two switches so one file serves every S5 experiment:
//   S5_PROFILE=full|lean   full: DO + Queue + Workflow + cron; lean: fetch only (many-modules variants)
//   S5_DO_STEP=created|renamed|deleted   which step of the Durable Object lifecycle sequence (DEC-47)
import { bindings, exports, triggers } from "cf/config";

const profile = process.env.S5_PROFILE ?? "full";
const doStep = process.env.S5_DO_STEP ?? "created";

export const generated = {
  env: (worker: string) =>
    profile === "lean"
      ? {}
      : {
          RECORDER: bindings.durableObject({ worker, exportName: "Recorder" }),
          // After the rename the binding points at the new class; after the delete there is no binding.
          ...(doStep === "created" ? { COUNTER: bindings.durableObject({ worker, exportName: "Counter" }) } : {}),
          ...(doStep === "renamed" ? { COUNTER: bindings.durableObject({ worker, exportName: "Tally" }) } : {}),
          JOBS: bindings.queue({ name: "cfnet-s5-jobs" }),
          PIPELINE: bindings.workflow({ name: `${worker}-pipeline`, worker, exportName: "Pipeline" }),
        },

  exports: (worker: string) =>
    profile === "lean"
      ? {}
      : {
          Recorder: exports.durableObject({ storage: "sqlite" }),
          ...(doStep === "created" ? { Counter: exports.durableObject({ storage: "sqlite" }) } : {}),
          ...(doStep === "renamed"
            ? {
                Counter: exports.durableObject({ state: "renamed", renamedTo: "Tally" }),
                Tally: exports.durableObject({ storage: "sqlite" }),
              }
            : {}),
          ...(doStep === "deleted" ? { Tally: exports.durableObject({ state: "deleted" }) } : {}),
          Pipeline: exports.workflow({ name: `${worker}-pipeline` }),
        },

  triggers: (_worker: string) =>
    profile === "lean"
      ? []
      : [
          triggers.queue({ name: "cfnet-s5-jobs", deadLetterQueue: "cfnet-s5-dlq", maxBatchSize: 5, maxBatchTimeout: 2, maxRetries: 2 }),
          triggers.scheduled({ schedule: "* * * * *" }),
        ],
};
