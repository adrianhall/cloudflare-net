// @ts-check
// cfw-il: reads the method bodies of a managed assembly (PE + ECMA-335 metadata, no dependencies) to tell an assembly with IL from one whose IL was
// stripped (the IL-stripped assemblies of an AOT build, `WasmStripILAfterAOT`: the IL of compiled methods is zeroed in place). An interpreter (JIT) bundle
// must contain only assemblies with IL; a stripped one starts the runtime and dies in `mono_wasm_load_runtime` (Mono `NIY ... <Module>:.cctor`).
//
// Exports: inspectAssembly(bytes), summarizeIl(dir), checkIl(summary, options) (the CFW2017 guard of cfw-stage).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const METHOD_DEF = 6;
const TABLE_COUNT = 64;

/**
 * Method body counts of one assembly.
 * - `methods`: MethodDef rows;
 * - `withBody`: methods with an IL body;
 * - `stripped`: methods that have a body slot whose IL was zeroed (code size 0, what ILStrip leaves: a valid method has at least `ret`);
 * - `bodiless`: managed methods with no body at all (RVA 0, not abstract, not P/Invoke, not an internal call): a few `extern` methods of a normal assembly, never a sign of stripping.
 *
 * @param {Uint8Array} bytes
 * @returns {{ methods: number, withBody: number, stripped: number, bodiless: number }}
 */
export function inspectAssembly(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (/** @type {number} */ o) => view.getUint16(o, true);
  const u32 = (/** @type {number} */ o) => view.getUint32(o, true);
  if (bytes.length < 0x80 || u16(0) !== 0x5a4d) throw new Error("not a PE file");
  const pe = u32(0x3c);
  if (u32(pe) !== 0x4550) throw new Error("no PE signature");
  const sections = u16(pe + 6);
  const optional = pe + 24;
  const magic = u16(optional);
  const directories = optional + (magic === 0x20b ? 112 : 96);
  const cliRva = u32(directories + 14 * 8);
  if (cliRva === 0) throw new Error("not a managed assembly (no CLI header)");
  const sectionTable = optional + u16(pe + 20);
  const rvaToOffset = (/** @type {number} */ rva) => {
    for (let i = 0; i < sections; i++) {
      const s = sectionTable + i * 40;
      const virtualAddress = u32(s + 12);
      const rawSize = u32(s + 16);
      const virtualSize = u32(s + 8);
      if (rva >= virtualAddress && rva < virtualAddress + Math.max(rawSize, virtualSize)) return rva - virtualAddress + u32(s + 20);
    }
    throw new Error(`RVA ${rva} is in no section`);
  };

  const metadata = rvaToOffset(u32(rvaToOffset(cliRva) + 8));
  if (u32(metadata) !== 0x424a5342) throw new Error("bad metadata signature");
  const versionLength = u32(metadata + 12);
  let cursor = metadata + 16 + versionLength + 2;
  const streamCount = u16(cursor);
  cursor += 2;
  /** @type {Record<string, number>} */
  const streams = {};
  for (let i = 0; i < streamCount; i++) {
    const offset = u32(cursor);
    cursor += 8;
    let end = cursor;
    while (bytes[end] !== 0) end++;
    streams[String.fromCharCode(...bytes.subarray(cursor, end))] = metadata + offset;
    cursor = (end + 1 + 3) & ~3;
  }
  const tables = streams["#~"] ?? streams["#-"];
  if (tables === undefined) throw new Error("no metadata tables stream");
  const heapSizes = bytes[tables + 6];
  const valid = view.getBigUint64(tables + 8, true);
  /** @type {number[]} */
  const rows = new Array(TABLE_COUNT).fill(0);
  let rowsAt = tables + 24;
  for (let t = 0; t < TABLE_COUNT; t++) {
    if ((valid >> BigInt(t)) & 1n) {
      rows[t] = u32(rowsAt);
      rowsAt += 4;
    }
  }
  const stringIndex = heapSizes & 1 ? 4 : 2;
  const guidIndex = heapSizes & 2 ? 4 : 2;
  const blobIndex = heapSizes & 4 ? 4 : 2;
  const tableIndex = (/** @type {number} */ t) => (rows[t] > 0xffff ? 4 : 2);
  const coded = (/** @type {number} */ bits, /** @type {number[]} */ ts) => (Math.max(...ts.map((t) => rows[t])) < 1 << (16 - bits) ? 2 : 4);

  // Row sizes of the tables before MethodDef (0 Module, 1 TypeRef, 2 TypeDef, 3 FieldPtr, 4 Field, 5 MethodPtr).
  const rowSize = [
    2 + stringIndex + 3 * guidIndex,
    coded(2, [0, 0x1a, 0x23, 1]) + 2 * stringIndex,
    4 + 2 * stringIndex + coded(2, [2, 1, 0x1b]) + tableIndex(4) + tableIndex(METHOD_DEF),
    tableIndex(4),
    2 + stringIndex + blobIndex,
    tableIndex(METHOD_DEF),
  ];
  let methodDefs = rowsAt;
  for (let t = 0; t < METHOD_DEF; t++) methodDefs += rows[t] * rowSize[t];
  const methodRow = 4 + 2 + 2 + stringIndex + blobIndex + tableIndex(8);

  let withBody = 0;
  let stripped = 0;
  let bodiless = 0;
  for (let i = 0; i < rows[METHOD_DEF]; i++) {
    const row = methodDefs + i * methodRow;
    const rva = u32(row);
    const implFlags = u16(row + 4);
    const flags = u16(row + 6);
    if (rva !== 0) {
      // ILStrip (WasmStripILAfterAOT) zeroes the IL of an AOT-compiled method in place and keeps its header, so the body has a code size of 0: a valid method has at least `ret`.
      const body = rvaToOffset(rva);
      const kind = bytes[body] & 0x3;
      const codeSize = kind === 0x2 ? bytes[body] >> 2 : kind === 0x3 ? u32(body + 4) : -1;
      if (codeSize === 0) stripped++;
      else withBody++;
      continue;
    }
    const abstract = (flags & 0x0400) !== 0;
    const pinvoke = (flags & 0x2000) !== 0;
    const codeType = implFlags & 0x3; // 0 IL, 1 native, 2 OPTIL, 3 runtime
    const internalCall = (implFlags & 0x1000) !== 0;
    const managedWithoutBody = codeType === 0 && !abstract && !pinvoke && !internalCall;
    if (managedWithoutBody) bodiless++;
  }
  return { methods: rows[METHOD_DEF], withBody, stripped, bodiless };
}

/**
 * Per-assembly body counts of the named files of a folder, for the stage manifest and the guard. A file that is not a readable managed assembly is reported with `invalid` (the guard fails
 * closed on it: it never skips what it cannot read).
 * @param {string} dir
 * @param {string[]} [names] the files to read (default: every *.dll and *.bin of the folder)
 * @returns {Record<string, { methods: number, stripped: number, invalid?: string }>}
 */
export function summarizeIl(dir, names = readdirSync(dir).filter((f) => f.endsWith(".dll") || f.endsWith(".bin"))) {
  /** @type {Record<string, { methods: number, stripped: number, invalid?: string }>} */
  const out = {};
  for (const name of [...names].sort()) {
    const bytes = readFileSync(join(dir, name));
    if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
      out[name] = { methods: 0, stripped: 0, invalid: "not a PE file (no MZ header)" };
      continue;
    }
    try {
      const r = inspectAssembly(bytes);
      out[name] = { methods: r.methods, stripped: r.stripped };
    } catch (e) {
      out[name] = { methods: 0, stripped: 0, invalid: String(/** @type {any} */ (e)?.message ?? e) };
    }
  }
  return out;
}

/** The assemblies an AOT build always compiles: the runtime library and the SDK's own runtime (the entry assembly of the Worker is added by the caller). */
// "aot-instances" (the AOT compiler's module of shared generic instances) is not an assembly and is dropped by cfw-stage.
const ALWAYS = ["System.Private.CoreLib", "Cloudflare.Workers"];

/**
 * The CFW2017 guard; it fails closed: an unreadable file, an expected assembly that is absent, or an AOT manifest that does not match is an error, never a skip.
 * - Every file must be a readable managed assembly.
 * - The runtime library, Cloudflare.Workers and (when named) the entry assembly must be in the bundle.
 * - Interpreter (JIT) bundle: no assembly may have a stripped method body (those come from an AOT build and the Worker cannot start).
 * - AOT bundle: the AOT manifest (`aotModules`: the assemblies the AOT compiler produced code for, read by the build from the AOT intermediates) must be non-empty and every module must be in
 *   the bundle; with ILStrip on (the default) the runtime library, Cloudflare.Workers and the entry assembly must be the stripped ones; an AOT bundle holding their IL is a mix of builds
 *   and its AOT code would not match the assemblies.
 * @param {Record<string, { methods: number, stripped: number, invalid?: string }>} summary from summarizeIl
 * @param {{ aot: boolean, entry?: string, stripIl: boolean, aotModules?: string[] }} o
 * @returns {{ name: string, message: string }[]}
 */
export function checkIl(summary, { aot, entry, stripIl, aotModules = [] }) {
  /** @type {{ name: string, message: string }[]} */
  const errors = [];
  const base = (/** @type {string} */ n) => n.replace(/\.(bin|dll)$/, "");
  const find = (/** @type {string} */ want) => Object.entries(summary).find(([n]) => base(n) === want);
  const clean = "Delete the obj and bin folders of the project (or run dotnet clean) and publish again.";
  for (const [name, v] of Object.entries(summary)) {
    if (v.invalid) errors.push({ name, message: `${name} is not a readable managed assembly (${v.invalid}); the bundle cannot be checked for stripped IL. ${clean}` });
  }
  const expected = [...ALWAYS, ...(entry ? [entry] : [])];
  for (const want of expected) {
    if (!find(want)) errors.push({ name: `${want}.bin`, message: `the bundle has no ${want} assembly although every Worker needs it. ${clean}` });
  }
  if (!aot) {
    for (const [name, v] of Object.entries(summary)) {
      if (!v.invalid && v.stripped > 0) {
        errors.push({
          name,
          message: `the interpreter bundle contains the IL-stripped assembly ${name} (${v.stripped} of ${v.methods} method bodies are empty): it comes from an AOT build's intermediates and the Worker would fail to start. ${clean} CloudflareAot=false must not reuse AOT output.`,
        });
      }
    }
    return errors;
  }
  if (aotModules.length === 0) errors.push({ name: "dotnet.native.wasm", message: `the AOT bundle (CloudflareAot=true) has an empty AOT manifest: the AOT compiler produced no module, so the bundle is not an AOT build. ${clean}` });
  for (const module of aotModules.map(base)) {
    if (!find(module)) errors.push({ name: `${module}.bin`, message: `the AOT manifest names ${module}, which is not in the bundle: the AOT code and the assemblies come from different builds. ${clean}` });
  }
  if (!stripIl) return errors;
  for (const want of expected) {
    const found = find(want);
    if (found && !found[1].invalid && found[1].stripped === 0) {
      errors.push({ name: found[0], message: `the AOT bundle (CloudflareAot=true) contains ${found[0]} with its IL (no stripped method body) although the AOT compiler compiles it: the bundle mixes assemblies of an interpreter build with AOT code. ${clean}` });
    }
  }
  return errors;
}
