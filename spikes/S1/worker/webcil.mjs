// Webcil wrapper unwrapping for the CompiledWasm layout (S1 chunk C).
// A Webcil `.wasm` assembly is a tiny WebAssembly module that imports `webcil.memory` and exports
// `getWebcilSize(ptr)` / `getWebcilPayload(ptr, size)`; the payload sits in a passive data segment. When Wrangler
// imports the file as a precompiled `WebAssembly.Module` (CompiledWasm rule) we can instantiate it (no compile
// from bytes) and copy the payload out into an ArrayBuffer for the managed runtime.
const PAGE = 65536;

/** @param {WebAssembly.Module} module @returns {ArrayBuffer} the raw Webcil payload bytes */
export function unwrapWebcil(module) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const { exports } = new WebAssembly.Instance(module, { webcil: { memory } });
  exports.getWebcilSize(0);
  const size = new DataView(memory.buffer).getUint32(0, true);
  const pages = Math.ceil(size / PAGE) + 1;
  if (pages > 1) memory.grow(pages - 1);
  exports.getWebcilPayload(0, size);
  return new Uint8Array(memory.buffer, 0, size).slice().buffer;
}
