// LOCAL-ONLY instrumentation (variant `phases`, staged as worker/phases.mjs by scripts/build.mjs): times every
// WebAssembly.instantiate call the loader makes. Deployed clocks do not advance during CPU work, so this is only
// meaningful under `cf dev`, where performance.now() advances.
const record = (globalThis.__cfwPhases = { instantiate: [] });
const real = WebAssembly.instantiate.bind(WebAssembly);
WebAssembly.instantiate = async function (...args) {
  const t = performance.now();
  try {
    return await real(...args);
  } finally {
    record.instantiate.push(Number((performance.now() - t).toFixed(3)));
  }
};
