// @ts-check
// Entry kinds of the host (DEC-75): frame marshalling, the handle table and failure mapping around host.mjs's run().
// P1 exports `fetch`; scheduled, queue and the Durable Object / Workflow entries are added in later phases.
import { CfwError, run } from "./host.mjs";
import config from "./host-config.generated.mjs";
import { KIND_REQUEST, KIND_RESPONSE, decodeFrame, encodeFrame, headerLines, parseResponseHead } from "./host-imports.mjs";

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

let nextInvocation = 0;

const PROBLEM_TITLES = new Map([
  [413, "Content Too Large"],
  [500, "Internal Server Error"],
  [503, "Service Unavailable"],
]);

/**
 * `application/problem+json` response with a small body (spec §6.1, §6.6). Details are never taken from .NET exceptions.
 * @param {number} status
 * @param {{ reason?: string, detail?: string }} [extra]
 */
function problem(status, extra = {}) {
  const body = { type: "about:blank", title: PROBLEM_TITLES.get(status) ?? "Error", status, ...(extra.detail ? { detail: extra.detail } : {}), ...(extra.reason ? { cfwReason: extra.reason } : {}) };
  const headers = new Headers({ "content-type": "application/problem+json" });
  if (extra.reason) headers.set("x-cfw-reason", extra.reason);
  if (status === 503) headers.set("retry-after", "1");
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * @param {Request} request
 * @returns {Promise<Uint8Array | null>} the buffered body, or null when it exceeds the cap
 */
async function readBody(request) {
  if (request.method === "GET" || request.method === "HEAD" || request.body === null) return new Uint8Array(0);
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > config.maxBodyBytes) return null;
  const bytes = new Uint8Array(await request.arrayBuffer());
  return bytes.length > config.maxBodyBytes ? null : bytes;
}

/**
 * @param {Uint8Array} frame
 * @returns {Response}
 */
function responseFromFrame(frame) {
  const { head, body } = decodeFrame(frame, KIND_RESPONSE);
  const { status, headers } = parseResponseHead(head);
  const nullBody = status === 101 || status === 204 || status === 205 || status === 304;
  const init = new Headers();
  for (const [name, value] of headers) init.append(name, value);
  return new Response(nullBody ? null : body, { status, headers: init });
}

/**
 * Worker `fetch` entry: route, then the sync call (no lock) or the async call under the per-isolate lock (spec §6.1, DEC-69).
 * @param {Request} request
 * @param {unknown} env
 * @param {{ waitUntil(p: Promise<unknown>): void }} ctx
 * @returns {Promise<Response>}
 */
export async function fetch(request, env, ctx) {
  const id = `f${++nextInvocation}`;
  let envHandle = 0;
  let ctxHandle = 0;
  try {
    const body = await readBody(request);
    if (body === null) return problem(413);
    const url = new URL(request.url);
    const frame = encodeFrame(KIND_REQUEST, `${request.method}\n${request.url}\n${headerLines(request.headers)}`, body);
    envHandle = register(env);
    ctxHandle = register(ctx);
    let route = 0;
    const bytes = await run({
      id,
      ctxLike: ctx,
      signal: request.signal,
      isAsync: (exports) => {
        route = exports.Route(request.method, url.pathname);
        return route >= 0 && (route & 1) === 1;
      },
      call: async (exports) => (route >= 0 && (route & 1) === 1 ? exports.TakeResult(await exports.HandleFetchAsync(route, envHandle, ctxHandle, frame)) : exports.HandleFetch(route, envHandle, ctxHandle, frame)),
    });
    return responseFromFrame(bytes);
  } catch (e) {
    if (e instanceof CfwError) return problem(e.status, { reason: e.reason, detail: e.detail });
    console.error(JSON.stringify({ cfw: "host-error", error: String(/** @type {any} */ (e)?.stack ?? e).slice(0, 2000) }));
    return problem(500);
  } finally {
    release(envHandle);
    release(ctxHandle);
  }
}
