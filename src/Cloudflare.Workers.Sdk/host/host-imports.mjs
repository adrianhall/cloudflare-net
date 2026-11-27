// @ts-check
// The `cfw` JSImport surface (DEC-71) and the frame codec (spec §6.3). Async operations return a host result id (a number);
// .NET pulls the payload with the synchronous take* imports, so no async import ever returns a byte array.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const FRAME_VERSION = 1;
export const KIND_REQUEST = 1;
export const KIND_RESPONSE = 2;

/** @param {string} value a header value; line breaks would break the line-oriented head */
const oneLine = (value) => value.replace(/[\r\n]+/g, " ");

/**
 * Builds a frame: u8 version | u8 kind | u16 flags | u32 headLen | head | body (little-endian).
 * @param {number} kind
 * @param {string} head
 * @param {Uint8Array} body
 */
export function encodeFrame(kind, head, body) {
  const headBytes = encoder.encode(head);
  const frame = new Uint8Array(8 + headBytes.length + body.length);
  const view = new DataView(frame.buffer);
  frame[0] = FRAME_VERSION;
  frame[1] = kind;
  view.setUint16(2, 0, true);
  view.setUint32(4, headBytes.length, true);
  frame.set(headBytes, 8);
  frame.set(body, 8 + headBytes.length);
  return frame;
}

/**
 * Splits a frame into its head text and body.
 * @param {Uint8Array} frame
 * @param {number} expectedKind
 */
export function decodeFrame(frame, expectedKind) {
  if (frame.length < 8 || frame[0] !== FRAME_VERSION || frame[1] !== expectedKind) throw new Error("cfw: malformed frame from .NET");
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const headLength = view.getUint32(4, true);
  if (headLength > frame.length - 8) throw new Error("cfw: frame head exceeds the frame");
  return { head: decoder.decode(frame.subarray(8, 8 + headLength)), body: frame.subarray(8 + headLength) };
}

/**
 * Head text of a header list: `count\nname:value…`.
 * @param {Iterable<[string, string]>} headers
 */
export function headerLines(headers) {
  const lines = [];
  for (const [name, value] of headers) lines.push(`${name}:${oneLine(value)}`);
  return `${lines.length}${lines.map((l) => "\n" + l).join("")}`;
}

/**
 * Parses `STATUS\ncount\nname:value…` into a status and header pairs.
 * @param {string} head
 */
export function parseResponseHead(head) {
  const lines = head.split("\n");
  const status = Number(lines[0]);
  const count = Number(lines[1]);
  /** @type {[string, string][]} */
  const headers = [];
  for (let i = 0; i < count; i++) {
    const line = lines[2 + i];
    const colon = line.indexOf(":");
    headers.push([line.slice(0, colon), line.slice(colon + 1)]);
  }
  return { status, headers };
}

// ---- handle table: small integers stand for JS objects (env, ctx) on the .NET side (spec §6.5) ----
/** @type {Map<number, unknown>} */
const handles = new Map();
let nextHandle = 0;
/** @param {unknown} value */
export function register(value) {
  handles.set(++nextHandle, value);
  return nextHandle;
}
/** @param {number} handle */
export function release(handle) {
  handles.delete(handle);
}
/** @param {number} handle */
export function lookup(handle) {
  return handles.get(handle);
}
/** Number of live handles (leak tests). */
export function handleCount() {
  return handles.size;
}

// ---- result store ----
/** @type {Map<number, any>} */
const results = new Map();
let nextResult = 0;
/** @param {any} value */
function putResult(value) {
  results.set(++nextResult, value);
  return nextResult;
}
/** Pulls a plain byte result (fetch): it is freed by the pull. D1 results are structured and freed by releaseResult. @param {number} id */
function takeResult(id) {
  if (!results.has(id)) throw new Error(`cfw: no host result ${id}`);
  const value = results.get(id);
  if (!isStructured(value)) results.delete(id);
  return value;
}
/** @param {any} value */
const isStructured = (value) => value !== null && typeof value === "object" && !(value instanceof Uint8Array);
/** @param {number} id */
function peekStructured(id) {
  const value = results.get(id);
  if (!isStructured(value)) throw new Error(`cfw: host result ${id} is not a structured result`);
  return value;
}

// ---- fetch ----
/** @type {Map<number, AbortController>} */
const controllers = new Map();

/**
 * @param {string} url
 * @param {string} method
 * @param {string} headerText `name:value` lines
 * @param {Uint8Array | null} body
 * @param {string} redirect
 * @param {number} controllerId
 * @returns {Promise<number>}
 */
async function fetchStart(url, method, headerText, body, redirect, controllerId) {
  const controller = new AbortController();
  controllers.set(controllerId, controller);
  try {
    const headers = new Headers();
    for (const line of headerText.split("\n")) {
      const colon = line.indexOf(":");
      if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1));
    }
    const response = await fetch(url, { method, headers, body: body && body.length ? /** @type {BodyInit} */ (body) : undefined, redirect: /** @type {RequestRedirect} */ (redirect), signal: controller.signal });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const head = `${response.status}\n${headerLines(response.headers)}`;
    return putResult(encodeFrame(KIND_RESPONSE, head, bytes));
  } finally {
    controllers.delete(controllerId);
  }
}

/** @param {number} controllerId */
function fetchAbort(controllerId) {
  controllers.get(controllerId)?.abort();
}

// ---- env values, logging ----
/**
 * String value of an env binding (variable or secret); null when the environment has none.
 * @param {number} envHandle
 * @param {string} name
 */
function envGetString(envHandle, name) {
  const value = /** @type {any} */ (lookup(envHandle))?.[name];
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
}

// The levels of Cloudflare.Workers.Logging.LogLevel: one console call per entry, the line is one JSON object (Workers Logs indexes its fields).
const CONSOLE_METHOD = ["debug", "debug", "log", "warn", "error", "error"];
/**
 * @param {number} level
 * @param {string} line
 */
function log(level, line) {
  console[/** @type {"log"} */ (CONSOLE_METHOD[level] ?? "log")](line);
}

// ---- D1 (DEC-13, DEC-71) ----
/** A schema-frame field: tabs and line breaks would break the tab/newline-separated frame. @param {unknown} text */
const field = (text) => String(text).replace(/[\t\r\n]+/g, " ");

const LARGE_ROWS = 32;
const LARGE_BYTES = 8192;
const MAX_INT32 = 2147483647;

/** A request parameter: a number, string or null as-is; `{"$b": base64}` becomes bytes. @param {any} p */
function decodeParam(p) {
  if (p !== null && typeof p === "object" && typeof p.$b === "string") {
    const bin = atob(p.$b);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  return p;
}

/** @param {Uint8Array} bytes */
function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Normalises one result cell: blobs (arrays or buffers) become `{"$b": base64}`, booleans 0/1; everything else is as the platform gave it. @param {any} v */
function cell(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (Array.isArray(v)) return { $b: toBase64(Uint8Array.from(v)) };
  if (v instanceof ArrayBuffer) return { $b: toBase64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { $b: toBase64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  return v;
}

/** @param {any} meta */
function metaOf(meta) {
  const m = meta ?? {};
  return {
    duration: m.duration ?? 0,
    changes: m.changes ?? 0,
    last_row_id: m.last_row_id ?? 0,
    changed_db: m.changed_db ?? false,
    size_after: m.size_after ?? 0,
    rows_read: m.rows_read ?? 0,
    rows_written: m.rows_written ?? 0,
    served_by_region: m.served_by_region ?? null,
    served_by_primary: m.served_by_primary ?? false,
  };
}


/**
 * Column kinds of a typed-column result: i (all int32), d (all numbers), s (strings, null allowed), b (blobs as base64, null allowed),
 * m (anything else, including numbers with nulls: one JSON text per cell).
 * @param {any[]} values
 */
function columnKind(values) {
  let allInt = true;
  let allNumber = true;
  let allString = true;
  let allBlob = true;
  let anyNull = false;
  let any = false;
  for (const v of values) {
    if (v === null) {
      anyNull = true;
      continue;
    }
    any = true;
    const isNumber = typeof v === "number";
    allNumber &&= isNumber;
    allInt &&= isNumber && Number.isInteger(v) && v >= -MAX_INT32 - 1 && v <= MAX_INT32;
    allString &&= typeof v === "string";
    allBlob &&= typeof v === "object" && typeof v.$b === "string";
  }
  if (!any) return "s";
  if (anyNull && allNumber) return "m";
  if (allInt) return "i";
  if (allNumber) return "d";
  if (allString) return "s";
  if (allBlob) return "b";
  return "m";
}

/**
 * Turns the platform's D1 results (`results` objects plus `meta`) into a host result: the array-row JSON frame for small results, typed columns with a schema
 * frame for large ones (more than 32 rows or 8 KB). Column names come from the first row (a column selected twice under one name collapses: documented).
 * @param {any[]} d1Results
 */
function shapeResults(d1Results) {
  const shaped = d1Results.map((r) => {
    const rows = r.results ?? [];
    const columns = r.columns ?? (rows.length ? Object.keys(rows[0]) : []);
    return { columns, rows: rows.map((/** @type {any} */ o) => columns.map((c) => cell(o[c]))), meta: metaOf(r.meta) };
  });
  const totalRows = shaped.reduce((n, r) => n + r.rows.length, 0);
  if (totalRows <= LARGE_ROWS) {
    // The threshold counts UTF-8 bytes (what crosses the boundary), not UTF-16 code units: few rows of non-ASCII text can pass 8 KB.
    const body = encoder.encode(JSON.stringify({ results: shaped }));
    if (body.length <= LARGE_BYTES) return { kind: "d1", schema: encoder.encode(`json\t${shaped.length}`), body, columns: [] };
  }
  /** @type {any[]} */
  const columns = [];
  let schema = `columns\t${shaped.length}\n`;
  for (const r of shaped) {
    schema += `R\t${r.rows.length}\t${r.columns.length}\t${JSON.stringify(r.meta)}\n`;
    r.columns.forEach((name, c) => {
      const values = r.rows.map((/** @type {any[]} */ row) => row[c]);
      const kind = columnKind(values);
      schema += `C\t${field(name)}\t${kind}\n`;
      if (kind === "i") columns.push(Int32Array.from(values));
      else if (kind === "d") columns.push(Float64Array.from(values));
      else if (kind === "s") columns.push(values);
      else if (kind === "b") columns.push(values.map((v) => (v === null ? null : v.$b)));
      else columns.push(values.map((v) => JSON.stringify(v)));
    });
  }
  return { kind: "d1", schema: encoder.encode(schema.replace(/\n$/, "")), body: null, columns };
}

/** @param {any} e @param {number} index */
function errorResult(e, index) {
  const message = field(e?.cause?.message ?? e?.message ?? e);
  return { kind: "d1", schema: encoder.encode(`error\t${index}\t${field(e?.name ?? "Error")}\t${message}`), body: null, columns: [] };
}

/**
 * Runs a D1 request (`{op: "all"|"batch"|"exec", ...}`). Failures never reject: they become an error result so the .NET side can map them to a D1Exception with
 * the statement index (known for a single statement; a batch failure carries the index when the platform's message names it, otherwise -1).
 * @param {number} envHandle
 * @param {string} binding
 * @param {Uint8Array} requestBytes
 * @returns {Promise<number>}
 */
async function d1Start(envHandle, binding, requestBytes) {
  let op = "";
  try {
    const db = /** @type {any} */ (lookup(envHandle))?.[binding];
    if (!db || typeof db.prepare !== "function") throw new Error(`D1 binding ${binding} is not available in this environment`);
    const request = JSON.parse(new TextDecoder().decode(requestBytes));
    op = request.op;
    if (op === "exec") {
      const r = await db.exec(request.sql);
      return putResult({ kind: "d1", schema: encoder.encode(`exec\t${r.count}\t${r.duration ?? 0}`), body: null, columns: [] });
    }
    const prepare = (/** @type {any} */ s) => db.prepare(s.sql).bind(...s.params.map(decodeParam));
    const results = op === "all" ? [await prepare(request.statements[0]).all()] : await db.batch(request.statements.map(prepare));
    return putResult(shapeResults(results));
  } catch (e) {
    const named = /(?:statement|query)\D{0,6}(\d+)/i.exec(String(/** @type {any} */ (e)?.message ?? ""));
    return putResult(errorResult(e, op === "all" ? 0 : named ? Number(named[1]) : -1));
  }
}

// ---- KV, R2 and Queues: one import, the operation is in the head (`u32 headLength | head JSON | body`) ----
/** @param {Uint8Array} request @returns {{ head: any, body: Uint8Array }} */
function splitBindingRequest(request) {
  const headLength = new DataView(request.buffer, request.byteOffset, request.byteLength).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(request.subarray(4, 4 + headLength)));
  return { head, body: request.subarray(4 + headLength) };
}

/** @param {any} head @param {Uint8Array} [body] */
function bindingResult(head, body = new Uint8Array(0)) {
  return putResult({ kind: "d1", schema: encoder.encode(JSON.stringify(head)), body, columns: [] });
}

/** @param {any} o an R2Object */
function r2Info(o) {
  return { key: o.key, size: o.size, etag: o.etag ?? "", uploaded: o.uploaded instanceof Date ? o.uploaded.getTime() : Number(o.uploaded ?? 0), contentType: o.httpMetadata?.contentType ?? null, customMetadata: o.customMetadata ?? {} };
}

/** @param {ArrayBuffer} buffer */
const bytesOf = (buffer) => new Uint8Array(buffer);

/** @param {any} kv @param {any} head @param {Uint8Array} body */
async function kvOperation(kv, head, body) {
  switch (head.op) {
    case "get": {
      const value = await kv.get(head.key, "arrayBuffer");
      return value === null ? bindingResult({ found: false }) : bindingResult({ found: true }, bytesOf(value));
    }
    case "getWithMetadata": {
      const { value, metadata } = await kv.getWithMetadata(head.key, "arrayBuffer");
      return value === null ? bindingResult({ found: false }) : bindingResult({ found: true, metadata: metadata ?? null }, bytesOf(value));
    }
    case "put": {
      /** @type {any} */
      const options = {};
      if (head.expirationTtl !== undefined) options.expirationTtl = head.expirationTtl;
      if (head.expiration !== undefined) options.expiration = head.expiration;
      if (head.metadata !== undefined) options.metadata = head.metadata;
      await kv.put(head.key, body.slice().buffer, options);
      return bindingResult({ ok: true });
    }
    case "delete":
      await kv.delete(head.key);
      return bindingResult({ ok: true });
    case "list": {
      const r = await kv.list({ prefix: head.prefix, limit: head.limit, cursor: head.cursor });
      return bindingResult({ keys: r.keys.map((/** @type {any} */ k) => ({ name: k.name, expiration: k.expiration ?? null, metadata: k.metadata ?? null })), list_complete: r.list_complete, cursor: r.cursor ?? null });
    }
    default:
      throw new Error(`unknown kv operation ${head.op}`);
  }
}

/** @param {any} r2 @param {any} head @param {Uint8Array} body */
async function r2Operation(r2, head, body) {
  switch (head.op) {
    case "get": {
      const o = await r2.get(head.key);
      return o === null ? bindingResult({ found: false }) : bindingResult({ found: true, object: r2Info(o) }, bytesOf(await o.arrayBuffer()));
    }
    case "head": {
      const o = await r2.head(head.key);
      return o === null ? bindingResult({ found: false }) : bindingResult({ found: true, object: r2Info(o) });
    }
    case "put": {
      /** @type {any} */
      const options = {};
      if (head.contentType) options.httpMetadata = { contentType: head.contentType };
      if (head.customMetadata) options.customMetadata = head.customMetadata;
      return bindingResult({ object: r2Info(await r2.put(head.key, body.slice().buffer, options)) });
    }
    case "delete":
      await r2.delete(head.key);
      return bindingResult({ ok: true });
    case "list": {
      const r = await r2.list({ prefix: head.prefix, limit: head.limit, cursor: head.cursor, delimiter: head.delimiter, include: ["httpMetadata", "customMetadata"] });
      return bindingResult({ objects: r.objects.map(r2Info), truncated: r.truncated, cursor: r.cursor ?? null, delimitedPrefixes: r.delimitedPrefixes ?? [] });
    }
    default:
      throw new Error(`unknown r2 operation ${head.op}`);
  }
}

/** @param {any} queue @param {any} head @param {Uint8Array} body */
async function queueOperation(queue, head, body) {
  const decoder = new TextDecoder();
  /** @type {any} */
  const options = head.delaySeconds === undefined ? undefined : { delaySeconds: head.delaySeconds };
  if (head.op === "send") {
    await queue.send(JSON.parse(decoder.decode(body)), { contentType: "json", ...options });
    return bindingResult({ ok: true });
  }
  if (head.op === "sendBatch") {
    let offset = 0;
    const messages = head.lengths.map((/** @type {number} */ length) => {
      const text = decoder.decode(body.subarray(offset, offset + length));
      offset += length;
      return { body: JSON.parse(text), contentType: "json" };
    });
    await queue.sendBatch(messages, options);
    return bindingResult({ ok: true });
  }
  throw new Error(`unknown queue operation ${head.op}`);
}

/**
 * Runs a KV, R2 or Queues operation. Failures never reject: they become `{"error": …}` so .NET can raise a BindingException.
 * @param {number} envHandle
 * @param {string} kind
 * @param {string} binding
 * @param {Uint8Array} request
 * @returns {Promise<number>}
 */
async function bindingStart(envHandle, kind, binding, request) {
  try {
    const target = /** @type {any} */ (lookup(envHandle))?.[binding];
    if (!target) throw new Error(`the ${kind} binding ${binding} is not available in this environment`);
    const { head, body } = splitBindingRequest(request);
    if (kind === "kv") return await kvOperation(target, head, body);
    if (kind === "r2") return await r2Operation(target, head, body);
    if (kind === "queue") return await queueOperation(target, head, body);
    throw new Error(`unknown binding kind ${kind}`);
  } catch (e) {
    return bindingResult({ error: field(/** @type {any} */ (e)?.message ?? e) });
  }
}

// ---- Durable Objects: storage (synchronous), alarms, ids and stub calls ----
/** @param {number} stateHandle @returns {any} the platform DurableObjectState */
const stateOf = (stateHandle) => lookup(stateHandle);

/** @param {number} envHandle @param {string} binding @returns {any} the namespace binding */
function namespaceOf(envHandle, binding) {
  const ns = /** @type {any} */ (lookup(envHandle))?.[binding];
  if (!ns || typeof ns.idFromName !== "function") throw new Error(`the Durable Object namespace ${binding} is not available in this environment`);
  return ns;
}

/** @param {number} envHandle @param {string} binding @param {boolean} isName @param {string} value @param {string | null} locationHint */
function stubOf(envHandle, binding, isName, value, locationHint) {
  const ns = namespaceOf(envHandle, binding);
  const id = isName ? ns.idFromName(value) : ns.idFromString(value);
  return locationHint ? ns.get(id, { locationHint }) : ns.get(id);
}

/** Parses `METHOD\nURL\ncount\nname:value…`. @param {string} head */
function parseRequestHead(head) {
  const lines = head.split("\n");
  const count = Number(lines[2]);
  /** @type {[string, string][]} */
  const headers = [];
  for (let i = 0; i < count; i++) {
    const line = lines[3 + i];
    const colon = line.indexOf(":");
    headers.push([line.slice(0, colon), line.slice(colon + 1)]);
  }
  return { method: lines[0], url: lines[1], headers };
}

/**
 * The Durable Object imports. The stub calls take the logical-call token of the calling lock holder as their first argument; host.mjs wraps them
 * (parking the holder while the call is outstanding, DEC-73) and removes it from the .NET-visible signature.
 */
export const durableObjectImports = {
  doStateId: /** @param {number} h */ (h) => String(stateOf(h).id),
  doSqlExec: /** @param {number} h @param {Uint8Array} request */ (h, request) => {
    try {
      const { statements } = JSON.parse(new TextDecoder().decode(request));
      const cursor = stateOf(h).storage.sql.exec(statements[0].sql, ...statements[0].params.map(decodeParam));
      const rows = cursor.toArray();
      return putResult(shapeResults([{ results: rows, columns: cursor.columnNames, meta: { rows_read: cursor.rowsRead, rows_written: cursor.rowsWritten, changes: cursor.rowsWritten, changed_db: cursor.rowsWritten > 0 } }]));
    } catch (e) {
      return putResult(errorResult(e, 0));
    }
  },
  doKvGet: /** @param {number} h @param {string} key */ (h, key) => stateOf(h).storage.kv.get(key) ?? null,
  doKvPut: /** @param {number} h @param {string} key @param {string} json */ (h, key, json) => void stateOf(h).storage.kv.put(key, json),
  doKvDelete: /** @param {number} h @param {string} key */ (h, key) => stateOf(h).storage.kv.delete(key) === true,
  doKvList: /** @param {number} h @param {string | null} prefix @param {number} limit */ (h, prefix, limit) => {
    /** @type {any} */
    const options = {};
    if (prefix) options.prefix = prefix;
    if (limit >= 0) options.limit = limit;
    return JSON.stringify([...stateOf(h).storage.kv.list(options)]);
  },
  doTransactionSync: /** @param {number} h @param {() => void} body */ (h, body) => void stateOf(h).storage.transactionSync(() => body()),
  doAlarmGet: /** @param {number} h */ async (h) => (await stateOf(h).storage.getAlarm()) ?? -1,
  doAlarmSet: /** @param {number} h @param {number} ms */ async (h, ms) => void (await stateOf(h).storage.setAlarm(ms)),
  doAlarmDelete: /** @param {number} h */ async (h) => void (await stateOf(h).storage.deleteAlarm()),
  doDeleteAll: /** @param {number} h */ async (h) => void (await stateOf(h).storage.deleteAll()),
  doIdString: /** @param {number} envHandle @param {string} binding @param {string} name */ (envHandle, binding, name) => String(namespaceOf(envHandle, binding).idFromName(name)),
  doNewId: /** @param {number} envHandle @param {string} binding @param {string | null} jurisdiction */ (envHandle, binding, jurisdiction) => {
    const ns = namespaceOf(envHandle, binding);
    return String(jurisdiction ? ns.newUniqueId({ jurisdiction }) : ns.newUniqueId());
  },
};

/**
 * Stub calls (raw: the first argument is the caller's logical-call token or null). The callee receives the token as a trailing `{$cfw}` argument (RPC)
 * or the `x-cfw-parent` header (fetch).
 */
export const stubCalls = {
  doRpcStart: /** @param {string | null} token @param {number} envHandle @param {string} binding @param {boolean} isName @param {string} value @param {string | null} hint @param {number} methodId @param {string} argsJson */ async (token, envHandle, binding, isName, value, hint, methodId, argsJson) =>
    String(await stubOf(envHandle, binding, isName, value, hint).cfwRpc(methodId, argsJson, token)),
  doFetchStart: /** @param {string | null} token @param {number} envHandle @param {string} binding @param {boolean} isName @param {string} value @param {string | null} hint @param {Uint8Array} frame */ async (token, envHandle, binding, isName, value, hint, frame) => {
    const { head, body } = decodeFrame(frame, KIND_REQUEST);
    const { method, url, headers } = parseRequestHead(head);
    const init = new Headers(headers);
    init.delete("x-cfw-parent"); // never forward a header the user's code copied from somewhere: the host sets it only for its own, validated token
    if (token) init.set("x-cfw-parent", token);
    const response = await stubOf(envHandle, binding, isName, value, hint).fetch(new Request(url, { method, headers: init, body: method === "GET" || method === "HEAD" || body.length === 0 ? undefined : /** @type {BodyInit} */ (body) }));
    return putResult(encodeFrame(KIND_RESPONSE, `${response.status}\n${headerLines(response.headers)}`, new Uint8Array(await response.arrayBuffer())));
  },
  // A service binding call (US-ENV-08): `env.NAME.fetch(request)` under the caller's token, exactly like a Durable Object fetch (the callee, in the same isolate, is lent the ticket).
  serviceFetchStart: /** @param {string | null} token @param {number} envHandle @param {string} binding @param {Uint8Array} frame */ async (token, envHandle, binding, frame) => {
    const service = /** @type {any} */ (lookup(envHandle))?.[binding];
    if (!service || typeof service.fetch !== "function") throw new Error(`the service binding ${binding} is not available in this environment`);
    const { head, body } = decodeFrame(frame, KIND_REQUEST);
    const { method, url, headers } = parseRequestHead(head);
    const init = new Headers(headers);
    init.delete("x-cfw-parent"); // never forward a header the user's code copied from somewhere: the host sets it only for its own, validated token
    if (token) init.set("x-cfw-parent", token);
    const response = await service.fetch(new Request(url, { method, headers: init, body: method === "GET" || method === "HEAD" || body.length === 0 ? undefined : /** @type {BodyInit} */ (body) }));
    return putResult(encodeFrame(KIND_RESPONSE, `${response.status}\n${headerLines(response.headers)}`, new Uint8Array(await response.arrayBuffer())));
  },
};

// ---- Workflows (P4) ----
/** @typedef {{ step: any, runCallback: (callbackId: number, parent?: string | null) => Promise<string>, NonRetryableError: new (message: string, name?: string) => Error }} WorkflowRun */

/** The platform's (or the callback's) error as the text .NET maps back: `CFW:wf:<ErrorName>: message`. @param {any} e */
function workflowError(e) {
  return new Error(`CFW:wf:${e?.name ?? "Error"}: ${e?.message ?? e}`);
}

/** The wire form of a callback frame (`ok\n<json>`, `err\n<name>\n<message>`, `nonretryable\n<name>\n<message>`) as the value or the thrown error the platform expects. @param {string} frame @param {WorkflowRun} run */
function callbackResult(frame, run) {
  const nl = frame.indexOf("\n");
  const kind = frame.slice(0, nl);
  const rest = frame.slice(nl + 1);
  if (kind === "ok") return JSON.parse(rest);
  const second = rest.indexOf("\n");
  const name = rest.slice(0, second);
  const message = rest.slice(second + 1);
  if (kind === "nonretryable") throw new run.NonRetryableError(message, name);
  throw Object.assign(new Error(message), { name });
}

/**
 * One platform `step.*` call of a run. `do` hands the platform a callback that asks the host to run the managed body (the callback id came from .NET); the others map
 * to `sleep`, `sleepUntil` and `waitForEvent`. Errors leave as `CFW:wf:<ErrorName>: message`.
 * @param {string | null} parent the token of the run, when it kept the lock while parked (its callbacks are lent it)
 * @param {number} stepHandle @param {string} op @param {string} name @param {string} argsJson @param {number} callbackId
 * @returns {Promise<string>} the result as JSON
 */
export async function workflowStepCall(parent, stepHandle, op, name, argsJson, callbackId) {
  const run = /** @type {WorkflowRun} */ (lookup(stepHandle));
  if (!run) throw new Error(`CFW:wf:Error: the workflow run of step handle ${stepHandle} has ended`);
  try {
    switch (op) {
      case "do": {
        const config = JSON.parse(argsJson);
        const body = async () => callbackResult(await run.runCallback(callbackId, parent), run);
        const value = Object.keys(config).length ? await run.step.do(name, config, body) : await run.step.do(name, body);
        return JSON.stringify(value ?? null);
      }
      case "sleep":
        await run.step.sleep(name, Number(argsJson));
        return "null";
      case "sleepUntil":
        await run.step.sleepUntil(name, new Date(Number(argsJson)));
        return "null";
      case "waitForEvent": {
        const o = JSON.parse(argsJson);
        const event = await run.step.waitForEvent(name, o.timeout === undefined ? { type: o.type } : { type: o.type, timeout: o.timeout });
        const at = event.timestamp instanceof Date ? event.timestamp.getTime() : Number(event.timestamp ?? 0);
        return JSON.stringify([event.payload ?? null, event.type ?? o.type, at]);
      }
      default:
        throw new Error(`unknown workflow step operation ${op}`);
    }
  } catch (e) {
    // A wait that ran out of time is the platform's timeout error; .NET gets a typed exception for it.
    if (op === "waitForEvent" && /time ?out|timed out/i.test(`${/** @type {any} */ (e)?.name} ${/** @type {any} */ (e)?.message}`)) throw new Error(`CFW:wf:WorkflowTimeoutError: ${/** @type {any} */ (e)?.message ?? "the event did not arrive in time"}`);
    throw workflowError(e);
  }
}

/** @param {number} envHandle @param {string} binding */
function workflowOf(envHandle, binding) {
  const wf = /** @type {any} */ (lookup(envHandle))?.[binding];
  if (!wf || typeof wf.create !== "function") throw new Error(`the workflow binding ${binding} is not available in this environment`);
  return wf;
}

/**
 * An operation of a workflow binding. The answers are JSON text: an instance id (a JSON string), a list of ids, or `[state, output, errorName, errorMessage]`.
 * @param {number} envHandle @param {string} binding @param {string} op @param {string} argsJson
 * @returns {Promise<string>}
 */
export async function workflowClient(envHandle, binding, op, argsJson) {
  try {
    const wf = workflowOf(envHandle, binding);
    const a = JSON.parse(argsJson);
    switch (op) {
      case "create":
        return JSON.stringify((await wf.create({ ...(a.id === undefined ? {} : { id: a.id }), params: a.params })).id);
      case "createBatch":
        return JSON.stringify((await wf.createBatch(a.map((/** @type {any} */ x) => ({ ...(x.id === undefined ? {} : { id: x.id }), params: x.params })))).map((/** @type {any} */ i) => i.id));
      case "get":
        return JSON.stringify((await wf.get(a.id)).id);
      case "status": {
        const status = await (await wf.get(a.id)).status();
        return JSON.stringify([status.status ?? "unknown", status.output ?? null, status.error?.name ?? null, status.error?.message ?? null]);
      }
      case "pause":
      case "resume":
      case "terminate":
      case "restart":
        await (await wf.get(a.id))[op]();
        return "null";
      case "sendEvent":
        await (await wf.get(a.id)).sendEvent({ type: a.type, payload: a.payload });
        return "null";
      default:
        throw new Error(`unknown workflow operation ${op}`);
    }
  } catch (e) {
    throw workflowError(e);
  }
}

/** Exported for the host's unit tests. */
export const d1Internals = { cell, columnKind, shapeResults, LARGE_ROWS, LARGE_BYTES };

export const hostImports = {
  bindingStart,
  fetchStart,
  fetchAbort,
  envGetString,
  log,
  d1Start,
  takeBytes: /** @param {number} id */ (id) => {
    const value = results.get(id);
    return isStructured(value) ? peekStructured(id).body : takeResult(id);
  },
  takeSchema: /** @param {number} id */ (id) => peekStructured(id).schema,
  takeI32: /** @param {number} id @param {number} col */ (id, col) => peekStructured(id).columns[col],
  takeF64: /** @param {number} id @param {number} col */ (id, col) => peekStructured(id).columns[col],
  takeStr: /** @param {number} id @param {number} col */ (id, col) => peekStructured(id).columns[col],
  releaseResult: /** @param {number} id */ (id) => void results.delete(id),
};
