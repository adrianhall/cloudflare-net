// @ts-check
// Entry kinds of the host (DEC-75): frame marshalling, the handle table and failure mapping around host.mjs's run().
// P1 exports `fetch`; scheduled, queue and the Durable Object / Workflow entries are added in later phases.
import { CfwError, clearRunAbort, ensureRuntime, experiment, registerRunAbort, run } from "./host.mjs";
import { lingerUntilIdle } from "./host-scheduler.mjs";
/*@cfw:test-hooks-start*/
import { setExperiment } from "./host.mjs";
/*@cfw:test-hooks-end*/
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
  return new Response(nullBody ? null : /** @type {BodyInit} */ (body), { status, headers: init });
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
    // The lending header is internal: a client can send it, and nothing in a Worker's request is ever a caller's lock token, so it never reaches managed code.
    // The lending tag (a service binding call from this isolate, DEC-73): run() validates isolate, holder and nonce, so a forged or foreign tag just queues; it never reaches managed code.
    const parent = request.headers.get("x-cfw-parent") ?? undefined;
    const headers = new Headers(request.headers);
    headers.delete("x-cfw-parent");
    const frame = encodeFrame(KIND_REQUEST, `${request.method}\n${request.url}\n${headerLines(headers)}`, body);
    envHandle = register(env);
    ctxHandle = register(ctx);
    let route = 0;
    const bytes = await run({
      id,
      ctxLike: ctx,
      signal: request.signal,
      parent,
      isAsync: (exports) => {
        route = exports.Route(request.method, url.pathname);
        return route >= 0 && (route & 1) === 1;
      },
      call: async (exports, token) => (route >= 0 && (route & 1) === 1 ? exports.TakeResult(await exports.HandleFetchAsync(route, envHandle, ctxHandle, frame, token)) : exports.HandleFetch(route, envHandle, ctxHandle, frame)),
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
        call: async (exports, token) => (h.async ? await exports.HandleScheduledAsync(h.index, envHandle, ctxHandle, event.cron, event.scheduledTime, token) : exports.HandleScheduled(h.index, envHandle, ctxHandle, event.cron, event.scheduledTime)),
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
 * The declared name of a queue: the value of CFW_QUEUES (a JSON object, deployed name -> declared name) for the deployed name, else the deployed name itself.
 * @param {any} env @param {string} deployed
 */
function queueDeclaredName(env, deployed) {
  try {
    const map = typeof env?.CFW_QUEUES === "string" ? JSON.parse(env.CFW_QUEUES) : undefined;
    return typeof map?.[deployed] === "string" ? map[deployed] : deployed;
  } catch {
    return deployed;
  }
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
  // The deployed name of the queue can differ from the declared one (CFW_QUEUE_<NAME> in the config, see cfw-config): CFW_QUEUES maps deployed names to declared names.
  const declared = queueDeclaredName(env, batch.queue);
  const handler = handlers.find((h) => h.queue === declared);
  if (!handler) {
    console.error(JSON.stringify({ level: "error", msg: `no consumer for queue "${batch.queue}"${declared === batch.queue ? "" : ` (declared as "${declared}")`}`, category: "Cloudflare.Workers.Host" }));
    throw new Error(`cfw: no consumer for queue "${batch.queue}"`);
  }
  const id = `q${++nextInvocation}`;
  const frame = new TextEncoder().encode(
    JSON.stringify({
      queue: declared,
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
      call: async (exports, token) => (handler.async ? exports.TakeResult(await exports.HandleQueueAsync(handler.index, envHandle, ctxHandle, frame, token)) : exports.HandleQueue(handler.index, envHandle, ctxHandle, frame)),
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

// ---- Durable Objects (DEC-74): the generated JS classes of worker.mjs call these ----
/** @typedef {{ ctx: any, env: any, typeId: number, ctxH: number, envH: number, objH: number, ready: Promise<void> | null }} DoSelf */

/**
 * Called by the constructor of a generated class. The only thing wrapped in `blockConcurrencyWhile` is the runtime readiness: a managed call under it hangs
 * (S10 §5.7). The managed object is created, and `OnInitAsync` run, lazily by the first event (`doReady`).
 * @param {any} ctx
 * @param {any} env
 * @param {number} typeId
 * @returns {DoSelf}
 */
export function doInit(ctx, env, typeId) {
  /*@cfw:test-hooks-start*/
  setExperiment(ctx.id?.name);
  /*@cfw:test-hooks-end*/
  ctx.blockConcurrencyWhile(async () => {
    await ensureRuntime();
  });
  return { ctx, env, typeId, ctxH: register(ctx), envH: register(env), objH: 0, ready: null };
}

/**
 * The once-per-object ready promise every event awaits: create the managed object (a synchronous call), then run `OnInitAsync` under the lock. A failure
 * clears the promise so the next event tries again.
 * @param {DoSelf} self
 * @param {string} id
 * @param {string | undefined} parent
 */
async function doReady(self, id, parent) {
  self.ready ??= (async () => {
    if (!self.objH) self.objH = await run({ id: `${id}c`, ctxLike: self.ctx, isAsync: false, parent, call: (exports) => exports.CreateObject(self.typeId, self.ctxH, self.envH) });
    if (!experiment("noinit")) await run({ id: `${id}i`, ctxLike: self.ctx, isAsync: true, parent, call: (exports, token) => exports.InitObjectAsync(self.objH, token) });
  })().catch((e) => {
    self.ready = null;
    throw e;
  });
  await self.ready;
}

/**
 * RPC with JSON in and JSON out. `argsJson` is a JSON array; `parent` is the caller's logical-call token when the caller is in this isolate.
 * @param {DoSelf} self
 * @param {number} methodId
 * @param {boolean} isAsync
 * @param {string} argsJson
 * @param {string | null | undefined} parent
 * @returns {Promise<string>}
 */
export async function doRpcRaw(self, methodId, isAsync, argsJson, parent) {
  const id = `d${++nextInvocation}`;
  const token = parent ?? undefined;
  if (experiment("jssql")) self.ctx.storage.sql.exec("SELECT 1").toArray(); // experiment: what the platform charges for the first SQL use, without .NET
  if (experiment("norpc")) return "1"; // experiment: the object is activated and the runtime is up, nothing else happens
  await doReady(self, id, token);
  if (experiment("nocall")) return "1"; // experiment: create (and init) the managed object, skip the method call
  return await run({ id, ctxLike: self.ctx, parent: token, isAsync, call: async (exports, token) => (isAsync ? await exports.InvokeObjectAsync(self.objH, methodId, argsJson, token) : exports.InvokeObject(self.objH, methodId, argsJson)) });
}

/**
 * The method a JS caller sees: positional arguments, a parsed result. The host's own tag (`{$cfw}`), when a .NET caller added one, is the last argument.
 * @param {DoSelf} self
 * @param {number} methodId
 * @param {boolean} isAsync
 * @param {any[]} args
 */
export async function doRpc(self, methodId, isAsync, args) {
  /** @type {string | undefined} */
  let parent;
  const last = args[args.length - 1];
  if (last !== null && typeof last === "object" && typeof last.$cfw === "string") parent = /** @type {string} */ (args.pop().$cfw);
  return JSON.parse(await doRpcRaw(self, methodId, isAsync, JSON.stringify(args), parent));
}

/**
 * Forwarded HTTP request (`stub.fetch`).
 * @param {DoSelf} self
 * @param {Request} request
 */
export async function doFetch(self, request) {
  const id = `d${++nextInvocation}`;
  // Only a token the host itself attached to an outbound call can lend (run() validates isolate, holder and nonce); the header never reaches managed code.
  const parent = request.headers.get("x-cfw-parent") ?? undefined;
  /** @type {string | undefined} */
  let failure;
  try {
    await doReady(self, id, parent);
    const headers = new Headers(request.headers);
    headers.delete("x-cfw-parent");
    const body = await readBody(new Request(request, { headers }));
    if (body === null) return problem(413);
    const frame = encodeFrame(KIND_REQUEST, `${request.method}\n${request.url}\n${headerLines(headers)}`, body);
    const bytes = await run({ id, ctxLike: self.ctx, parent, isAsync: true, signal: request.signal, call: async (exports, token) => exports.TakeResult(await exports.ObjectFetchAsync(self.objH, frame, token)) });
    return responseFromFrame(bytes);
  } catch (e) {
    if (e instanceof CfwError) return problem(e.status, { reason: e.reason, detail: e.detail });
    failure = String(/** @type {any} */ (e)?.stack ?? e);
    console.error(JSON.stringify({ cfw: "host-error", error: failure.slice(0, 2000) }));
    return problem(500);
  }
}

/**
 * The alarm event. A failure is rethrown so the platform retries it.
 * @param {DoSelf} self
 * @param {{ retryCount?: number, isRetry?: boolean } | undefined} info
 */
export async function doAlarm(self, info) {
  const id = `d${++nextInvocation}`;
  await doReady(self, id, undefined);
  await run({ id, ctxLike: self.ctx, isAsync: true, call: (exports, token) => exports.ObjectAlarmAsync(self.objH, info?.retryCount ?? 0, info?.isRetry === true, token) });
}

// ---- Workflows (P4): the generated JS classes of worker.mjs call this ----
/**
 * The `run` of a generated WorkflowEntrypoint class: the managed run goes through run() (the lock, the heartbeat, the linger) with the platform's step object in the
 * handle table. While the run waits on a `step.*` call it holds no lock (host.mjs, workflowParking); the body of a `step.do` comes back through `runCallback`, an
 * ordinary call that takes the lock like any other. The output is the JSON the managed run wrote.
 * @param {{ ctx: any, env: any }} self the WorkflowEntrypoint instance
 * @param {number} typeId
 * @param {{ payload?: unknown, timestamp?: Date | number, instanceId?: string }} event
 * @param {any} step the platform's step object
 * @param {new (message: string, name?: string) => Error} NonRetryableError
 */
export async function workflowRun(self, typeId, event, step, NonRetryableError) {
  const id = `w${++nextInvocation}`;
  const envHandle = register(self.env);
  /** @type {(reason: Error) => void} */
  let abortRun = () => {};
  const stepHandle = register({
    step,
    NonRetryableError,
    runCallback: async (/** @type {number} */ callbackId, /** @type {string | null | undefined} */ parent) => {
      const frame = await run({
        id: `c${++nextInvocation}`,
        parent: parent ?? undefined,
        isAsync: true,
        call: async (exports, token) => new TextDecoder().decode(exports.TakeResult(await exports.RunCallbackAsync(callbackId, token))),
      });
      // The callback may run in a request context of its own: Mono's pending jobs must be done before it ends, or workerd cancels their timers and a later request fires them.
      await lingerUntilIdle();
      return frame;
    },
  });
  /** @type {string | null} */
  let runToken = null;
  try {
    const at = event.timestamp instanceof Date ? event.timestamp.getTime() : Number(event.timestamp ?? Date.now());
    // The platform-facing promise: rejected (retryably) when the run cannot be resumed, so the platform replays it on a fresh isolate.
    const aborted = new Promise((_, reject) => void (abortRun = reject));
    const output = await Promise.race([
      run({
        id,
        ctxLike: self.ctx,
        isAsync: true,
        call: (exports, token) => {
          runToken = token;
          if (token) registerRunAbort(token, abortRun);
          return exports.RunWorkflowAsync(typeId, envHandle, String(event.instanceId ?? ""), at, JSON.stringify(event.payload ?? null), stepHandle, token);
        },
      }),
      aborted,
    ]);
    return JSON.parse(/** @type {string} */ (output));
  } finally {
    if (runToken) clearRunAbort(runToken);
    release(envHandle);
    release(stepHandle);
  }
}
