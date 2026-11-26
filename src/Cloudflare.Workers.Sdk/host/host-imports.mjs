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

// ---- result store ----
/** @type {Map<number, any>} */
const results = new Map();
let nextResult = 0;
/** @param {any} value */
function putResult(value) {
  results.set(++nextResult, value);
  return nextResult;
}
/** @param {number} id */
function takeResult(id) {
  if (!results.has(id)) throw new Error(`cfw: no host result ${id}`);
  const value = results.get(id);
  results.delete(id);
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
    const response = await fetch(url, { method, headers, body: body && body.length ? body : undefined, redirect: /** @type {RequestRedirect} */ (redirect), signal: controller.signal });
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

export const hostImports = {
  fetchStart,
  fetchAbort,
  takeBytes: /** @param {number} id */ (id) => takeResult(id),
  takeI32: /** @param {number} id @param {number} col */ (id, col) => takeResult(id).i32[col],
  takeF64: /** @param {number} id @param {number} col */ (id, col) => takeResult(id).f64[col],
  takeStr: /** @param {number} id @param {number} col */ (id, col) => takeResult(id).str[col],
  takeSchema: /** @param {number} id */ (id) => takeResult(id).schema,
};
