// The budgets of the POC (IMP-78, a user decision): 50 % of the documented Cloudflare limits. One place for every Node tool and test; the MSBuild default of the size gate is
// `CloudflareSizeBudgetKB` in Sdk.props (32768, the same value in KiB). The S2-derived figures of the earlier spec (cold CPU 310 / 510 / 520 / 735 ms, wall 600-960 ms, startup 60 / 120
// and 110 / 200 ms, memory 64 / 90 MiB, upload 6 / 9 / 10.5 MiB) are no longer gates; reports may carry them as informational `reference` fields.
export const BUDGETS = Object.freeze({
  /** `startup_time_ms` (module parse + global scope): one gate for JIT and AOT. */
  startupMs: 500,
  /** CPU of one cold invocation: hello, Orders, a Durable Object activation, a Worker + Durable Object chain (PT-COLD*). */
  coldCpuMs: 15000,
  /** `blockConcurrencyWhile` and the Durable Object runtime start. */
  blockConcurrencyMs: 15000,
  /** Upload size, uncompressed, every sample and template, AOT included (CFW2001). */
  uploadMiB: 32,
  /** Memory high-water per isolate (linear wasm memory; PT-MEM, PT-HEAP). */
  memoryMB: 64,
  /** Wall time of a cron, queue or alarm invocation. HTTP and Durable Object wall time have no gate: they are measured and reported. */
  scheduledWallMs: 450000,
});

/** The earlier S2-derived figures, informational only (never gated). */
export const REFERENCE = Object.freeze({
  coldCpuMs: { hello: 520, doActivation: 310, chain: 510, ordersJit: 735, ordersAot: 665 },
  coldWallMs: { hello: 600, doActivation: 760, chain: 960, ordersJit: 915, ordersAot: 835 },
  startupMs: { jit: { warn: 60, fail: 120 }, aot: { warn: 110, fail: 200 } },
  memoryMiB: { hello: 64, orders: 90 },
  uploadMiB: { hello: 6, orders: 9, helloAot: 8, ordersAot: 10.5 },
});
