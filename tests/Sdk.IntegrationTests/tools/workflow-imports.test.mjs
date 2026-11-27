// The JavaScript side of Workflows (P4): the platform step calls and the binding operations of host-imports.mjs, against fakes of the platform objects.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { hostDir } from "./support.mjs";

const { register, release, workflowClient, workflowStepCall } = await import(pathToFileURL(join(hostDir, "host-imports.mjs")).href);

class NonRetryableError extends Error {
  constructor(message, name) {
    super(message);
    this.name = name ?? "NonRetryableError";
  }
}

/** A fake platform step: `do` calls the callback once (the platform's retries are not simulated here). */
function fakeStep(log) {
  return {
    async do(name, a, b) {
      log.push(["do", name, typeof a === "function" ? null : a]);
      return await (typeof a === "function" ? a : b)();
    },
    async sleep(name, ms) {
      log.push(["sleep", name, ms]);
    },
    async sleepUntil(name, date) {
      log.push(["sleepUntil", name, date.getTime()]);
    },
    async waitForEvent(name, options) {
      log.push(["waitForEvent", name, options]);
      if (options.type === "late") throw Object.assign(new Error("Execution timed out after 100ms"), { name: "WorkflowTimeoutError" });
      return { payload: { ok: true }, type: options.type, timestamp: new Date(1700000000000) };
    },
  };
}

function handleFor(log, frame = "ok\n{\"v\":1}") {
  return register({ step: fakeStep(log), NonRetryableError, runCallback: async (id) => (log.push(["callback", id]), frame) });
}

describe("workflowStepCall", () => {
  test("do runs the managed callback through the platform step and returns the stored result as JSON; an empty configuration is not passed", async () => {
    const log = [];
    const h = handleFor(log);
    assert.equal(await workflowStepCall(null, h, "do", "charge", "{}", 7), "{\"v\":1}");
    assert.deepEqual(log, [["do", "charge", null], ["callback", 7]]);
    log.length = 0;
    await workflowStepCall(null, h, "do", "retry", "{\"retries\":{\"limit\":2,\"delay\":10,\"backoff\":\"constant\"},\"timeout\":5000}", 8);
    assert.deepEqual(log[0], ["do", "retry", { retries: { limit: 2, delay: 10, backoff: "constant" }, timeout: 5000 }]);
    release(h);
  });

  test("a callback frame that is an error becomes the error the platform expects: retryable as an Error with the name, non-retryable as NonRetryableError", async () => {
    const retryable = handleFor([], "err\nInvalidOperationException\nboom\nsecond line");
    await assert.rejects(workflowStepCall(null, retryable, "do", "x", "{}", 1), (e) => /CFW:wf:InvalidOperationException: boom\nsecond line/.test(e.message));
    const fatal = handleFor([], "nonretryable\nNonRetryableException\nnever again");
    await assert.rejects(workflowStepCall(null, fatal, "do", "x", "{}", 1), (e) => /CFW:wf:NonRetryableException: never again/.test(e.message));
    release(retryable);
    release(fatal);
  });

  test("sleep, sleepUntil and waitForEvent map to the platform calls; the event comes back as [payload, type, timestamp]", async () => {
    const log = [];
    const h = handleFor(log);
    assert.equal(await workflowStepCall(null, h, "sleep", "s", "1500", 0), "null");
    assert.equal(await workflowStepCall(null, h, "sleepUntil", "u", "1700000000000", 0), "null");
    assert.equal(await workflowStepCall(null, h, "waitForEvent", "w", "{\"type\":\"approval\",\"timeout\":60000}", 0), "[{\"ok\":true},\"approval\",1700000000000]");
    assert.equal(await workflowStepCall(null, h, "waitForEvent", "w2", "{\"type\":\"approval\"}", 0), "[{\"ok\":true},\"approval\",1700000000000]");
    assert.deepEqual(log, [["sleep", "s", 1500], ["sleepUntil", "u", 1700000000000], ["waitForEvent", "w", { type: "approval", timeout: 60000 }], ["waitForEvent", "w2", { type: "approval" }]]);
    release(h);
  });

  test("a wait that times out is reported as the typed timeout error; other failures keep their name and message; an ended run is an error", async () => {
    const h = handleFor([]);
    await assert.rejects(workflowStepCall(null, h, "waitForEvent", "w", "{\"type\":\"late\"}", 0), (e) => /^CFW:wf:WorkflowTimeoutError: Execution timed out/.test(e.message));
    await assert.rejects(workflowStepCall(null, h, "frobnicate", "x", "{}", 0), (e) => /CFW:wf:Error: unknown workflow step operation frobnicate/.test(e.message));
    release(h);
    await assert.rejects(workflowStepCall(null, h, "sleep", "s", "1", 0), (e) => /has ended/.test(e.message));
  });
});

describe("workflowClient", () => {
  function envWith(log) {
    const instance = (id) => ({
      id,
      status: async () => ({ status: id === "done" ? "complete" : "running", output: id === "done" ? { r: 1 } : undefined, error: id === "bad" ? { name: "Boom", message: "it broke" } : undefined }),
      pause: async () => void log.push(["pause", id]),
      resume: async () => void log.push(["resume", id]),
      terminate: async () => void log.push(["terminate", id]),
      restart: async () => void log.push(["restart", id]),
      sendEvent: async (e) => void log.push(["sendEvent", id, e]),
    });
    return register({
      FLOW: {
        create: async (o) => (log.push(["create", o]), instance(o.id ?? "generated")),
        createBatch: async (list) => (log.push(["createBatch", list]), list.map((o, i) => instance(o.id ?? `g${i}`))),
        get: async (id) => {
          if (id === "missing") throw new Error("instance.not_found");
          return instance(id);
        },
      },
    });
  }

  test("create, createBatch and get answer ids; an id is only passed when there is one", async () => {
    const log = [];
    const h = envWith(log);
    assert.equal(await workflowClient(h, "FLOW", "create", "{\"id\":\"a\",\"params\":{\"n\":1}}"), "\"a\"");
    assert.equal(await workflowClient(h, "FLOW", "create", "{\"params\":5}"), "\"generated\"");
    assert.equal(await workflowClient(h, "FLOW", "createBatch", "[{\"id\":\"x\",\"params\":1},{\"params\":2}]"), "[\"x\",\"g1\"]");
    assert.equal(await workflowClient(h, "FLOW", "get", "{\"id\":\"b\"}"), "\"b\"");
    assert.deepEqual(log[0], ["create", { id: "a", params: { n: 1 } }]);
    assert.deepEqual(log[1], ["create", { params: 5 }]);
    release(h);
  });

  test("status answers [state, output, errorName, errorMessage]; the control operations and events reach the instance", async () => {
    const log = [];
    const h = envWith(log);
    assert.equal(await workflowClient(h, "FLOW", "status", "{\"id\":\"done\"}"), "[\"complete\",{\"r\":1},null,null]");
    assert.equal(await workflowClient(h, "FLOW", "status", "{\"id\":\"bad\"}"), "[\"running\",null,\"Boom\",\"it broke\"]");
    for (const op of ["pause", "resume", "terminate", "restart"]) assert.equal(await workflowClient(h, "FLOW", op, "{\"id\":\"i\"}"), "null");
    assert.equal(await workflowClient(h, "FLOW", "sendEvent", "{\"id\":\"i\",\"type\":\"approval\",\"payload\":{\"ok\":1}}"), "null");
    assert.deepEqual(log, [["pause", "i"], ["resume", "i"], ["terminate", "i"], ["restart", "i"], ["sendEvent", "i", { type: "approval", payload: { ok: 1 } }]]);
    release(h);
  });

  test("failures leave as CFW:wf:<name>: message; a missing binding and an unknown operation are errors", async () => {
    const h = envWith([]);
    await assert.rejects(workflowClient(h, "FLOW", "get", "{\"id\":\"missing\"}"), (e) => /CFW:wf:Error: instance.not_found/.test(e.message));
    await assert.rejects(workflowClient(h, "OTHER", "get", "{\"id\":\"a\"}"), (e) => /binding OTHER is not available/.test(e.message));
    await assert.rejects(workflowClient(h, "FLOW", "explode", "{}"), (e) => /unknown workflow operation explode/.test(e.message));
    release(h);
  });
});
