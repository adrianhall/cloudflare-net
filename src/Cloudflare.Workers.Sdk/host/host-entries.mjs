// @ts-check
// Entry kinds of the host (DEC-75): frame marshalling, the handle table and failure mapping around host.mjs's run().
// P1 exports `fetch`; scheduled, queue and the Durable Object / Workflow entries are added in later phases.
import { CfwError, run } from "./host.mjs";
import config from "./host-config.generated.mjs";
import { KIND_REQUEST, KIND_RESPONSE, decodeFrame, encodeFrame, headerLines, parseResponseHead, register, release } from "./host-imports.mjs";

export { handleCount, lookup } from "./host-imports.mjs";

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

/**
 * Worker `scheduled` entry: every handler registered for the cron expression runs in turn (each through run(): lock, linger). A failure is rethrown after
 * the others ran, so the platform's retry policy applies.
 * @param {{ cron: string, scheduledTime: number }} event
 * @param {unknown} env
 * @param {{ waitUntil(p: Promise<unknown>): void }} ctx
 * @param {{ cron: string, index: number, async: boolean }[]} handlers
 */
export async function scheduled(event, env, ctx, handlers) {
  const matching = handlers.filter((h) => h.cron === event.cron);
  if (matching.length === 0) {
    console.error(JSON.stringify({ level: "error", msg: `no cron handler for "${event.cron}"`, category: "Cloudflare.Workers.Host" }));
    throw new Error(`cfw: no cron handler for "${event.cron}"`);
  }
  /** @type {unknown} */
  let failure = null;
  for (const h of matching) {
    const id = `s${++nextInvocation}`;
    const envHandle = register(env);
    const ctxHandle = register(ctx);
    try {
      await run({
        id,
        ctxLike: ctx,
        isAsync: h.async,
        call: async (exports) => (h.async ? await exports.HandleScheduledAsync(h.index, envHandle, ctxHandle, event.cron, event.scheduledTime) : exports.HandleScheduled(h.index, envHandle, ctxHandle, event.cron, event.scheduledTime)),
      });
    } catch (e) {
      failure ??= e;
      if (!(e instanceof CfwError)) console.error(JSON.stringify({ cfw: "host-error", error: String(/** @type {any} */ (e)?.stack ?? e).slice(0, 2000) }));
    } finally {
      release(envHandle);
      release(ctxHandle);
    }
  }
  if (failure) throw failure;
}

/**
 * Worker `queue` entry: the batch crosses as JSON, the answer is ack/retry instruction lines applied to the platform batch. An unhandled exception in .NET
 * comes back as `error`: explicit acks are applied, then the invocation fails so the platform retries the rest of the batch.
 * @param {{ queue: string, messages: any[], ackAll(): void, retryAll(o?: { delaySeconds?: number }): void }} batch
 * @param {unknown} env
 * @param {{ waitUntil(p: Promise<unknown>): void }} ctx
 * @param {{ queue: string, index: number, async: boolean }[]} handlers
 */
export async function queue(batch, env, ctx, handlers) {
  const handler = handlers.find((h) => h.queue === batch.queue);
  if (!handler) {
    console.error(JSON.stringify({ level: "error", msg: `no consumer for queue "${batch.queue}"`, category: "Cloudflare.Workers.Host" }));
    throw new Error(`cfw: no consumer for queue "${batch.queue}"`);
  }
  const id = `q${++nextInvocation}`;
  const frame = new TextEncoder().encode(
    JSON.stringify({
      queue: batch.queue,
      messages: batch.messages.map((m) => ({ id: m.id, timestamp: m.timestamp instanceof Date ? m.timestamp.getTime() : Number(m.timestamp), attempts: m.attempts ?? 1, body: m.body === undefined ? null : m.body })),
    }),
  );
  const envHandle = register(env);
  const ctxHandle = register(ctx);
  try {
    const bytes = await run({
      id,
      ctxLike: ctx,
      isAsync: handler.async,
      call: async (exports) => (handler.async ? exports.TakeResult(await exports.HandleQueueAsync(handler.index, envHandle, ctxHandle, frame)) : exports.HandleQueue(handler.index, envHandle, ctxHandle, frame)),
    });
    const lines = new TextDecoder().decode(bytes).split("\n");
    const seconds = (/** @type {string} */ text) => (text === "-" || text === undefined ? undefined : { delaySeconds: Number(text) });
    for (const line of lines.slice(1)) {
      const [op, a, b] = line.split("\t");
      if (op === "ackAll") batch.ackAll();
      else if (op === "retryAll") batch.retryAll(seconds(a));
    }
    for (const line of lines.slice(1)) {
      const [op, a, b] = line.split("\t");
      if (op === "ack") batch.messages[Number(a)].ack();
      else if (op === "retry") batch.messages[Number(a)].retry(seconds(b));
    }
    if (lines[0] === "error") throw new Error("cfw: the queue consumer failed; the platform retries the unacknowledged messages");
  } finally {
    release(envHandle);
    release(ctxHandle);
  }
}
