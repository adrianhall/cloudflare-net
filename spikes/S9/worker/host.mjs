// S9 host shim: lazy runtime init (DEC-15), payload store, and the JS side of option (c).
// Never compiles WebAssembly from bytes (DEC-03): see S1's stage patches. Timer pump (DEC-65) lives in index.mjs.
import { dotnet } from "./dotnet/dotnet.js";
import bootConfig from "./dotnet/boot.generated.mjs";
import { PAY, buildPayload, COLUMNS } from "./payloads.mjs";

export const isolateId = Math.random().toString(16).slice(2, 10);
export const counters = { requests: 0 };

/** name -> {object,text,bytes}; only the payloads a request asked for are built (keeps isolate memory attributable). */
const payloads = {};
export function payload(name) {
  return (payloads[name] ??= buildPayload(name));
}
export function dropPayloads() {
  for (const k of Object.keys(payloads)) delete payloads[k];
  lastStringified = null;
}

let exportsRef = null;
export let lastStringified = null; // last JSON string produced by the JS side of option (c) (correctness check)

const nameOf = (pay) => Object.keys(PAY).find((k) => PAY[k] === pay);

const hostImports = {
  // C# -> JS, deserialise direction: JSON.parse in V8, then hand typed fields to C# (Sink exports).
  jsDeser: (pay) => {
    const name = nameOf(pay);
    const o = JSON.parse(payload(name).text);
    const sink = exportsRef.Sink;
    if (name === "small") {
      sink.Small(o.id, o.method, o.path, o.user.id, o.user.name, o.tags, o.ratio, o.debug, o.note);
      return;
    }
    let rows;
    if (name === "raw") {
      rows = o.rows;
      const n = rows.length, col = (c) => COLUMNS.indexOf(c);
      const get = (c) => { const j = col(c); const a = new Array(n); for (let i = 0; i < n; i++) a[i] = rows[i][j]; return a; };
      sink.Rows(Int32Array.from(get("id")), get("name"), get("email"), Float64Array.from(get("score")), Int32Array.from(get("active"), (b) => (b ? 1 : 0)), get("created_at"), get("note"), Int32Array.from(get("qty")), o.meta.duration, o.meta.rows_read, o.meta.rows_written, o.meta.served_by);
      return;
    }
    rows = o.results;
    const n = rows.length;
    const id = new Int32Array(n), score = new Float64Array(n), active = new Int32Array(n), qty = new Int32Array(n);
    const nm = new Array(n), em = new Array(n), cr = new Array(n), no = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      id[i] = r.id; nm[i] = r.name; em[i] = r.email; score[i] = r.score; active[i] = r.active ? 1 : 0; cr[i] = r.created_at; no[i] = r.note; qty[i] = r.qty;
    }
    sink.Rows(id, nm, em, score, active, cr, no, qty, o.meta.duration, o.meta.rows_read, o.meta.rows_written, o.meta.served_by);
  },
  // C# -> JS, serialise direction: rebuild the object in JS and JSON.stringify it there.
  jsSerSmall: (id, method, path, userId, userName, tags, ratio, debug, note) => {
    lastStringified = JSON.stringify({ id, method, path, user: { id: userId, name: userName }, tags: Array.from(tags), ratio, debug, note });
    return lastStringified.length;
  },
  jsSerRows: (pay, id, name, email, score, active, created, note, qty, duration, rowsRead, rowsWritten, servedBy) => {
    const n = id.length;
    const meta = { duration, rows_read: rowsRead, rows_written: rowsWritten, served_by: servedBy };
    if (pay === PAY.raw) {
      const rows = new Array(n);
      for (let i = 0; i < n; i++) rows[i] = [id[i], name[i], email[i], score[i], active[i] !== 0, created[i], note[i], qty[i]];
      lastStringified = JSON.stringify({ columns: COLUMNS, rows, meta });
    } else {
      const results = new Array(n);
      for (let i = 0; i < n; i++) {
        results[i] = { id: id[i], name: name[i], email: email[i], score: score[i], active: active[i] !== 0, created_at: created[i], note: note[i], qty: qty[i] };
      }
      lastStringified = JSON.stringify({ results, meta });
    }
    return lastStringified.length;
  },
  // Opaque bytes crossing (the DEC-13 frame transport): JS -> .NET copy and .NET -> JS copy.
  jsBytesIn: (pay) => payload(nameOf(pay)).bytes,
  jsBytesOut: (data) => data.length,
};

let runtimePromise;

/** Memoised .NET runtime: {api, exports}. */
export function ensureRuntime() {
  return (runtimePromise ??= start().catch((err) => {
    runtimePromise = undefined;
    throw err;
  }));
}

async function start() {
  const api = await dotnet.withConfig(bootConfig).withDiagnosticTracing(false).create();
  api.setModuleImports("s9", hostImports);
  const exports = await api.getAssemblyExports(bootConfig.mainAssemblyName);
  exportsRef = exports;
  return { api, exports };
}

export function linearMemoryBytes(api) {
  return api.Module.HEAPU8.byteLength;
}
