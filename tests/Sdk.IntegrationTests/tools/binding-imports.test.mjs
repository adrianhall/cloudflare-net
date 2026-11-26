// The host's KV, R2 and Queues import (`bindingStart`): request framing, the platform calls it makes and error answers, against fake platform bindings.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { hostDir } from "./support.mjs";

const imports = await import(pathToFileURL(join(hostDir, "host-imports.mjs")).href);
const { hostImports, register } = imports;

/** @param {any} head @param {Uint8Array} [body] */
function request(head, body = new Uint8Array(0)) {
  const headBytes = new TextEncoder().encode(JSON.stringify(head));
  const out = new Uint8Array(4 + headBytes.length + body.length);
  new DataView(out.buffer).setUint32(0, headBytes.length, true);
  out.set(headBytes, 4);
  out.set(body, 4 + headBytes.length);
  return out;
}

/** Runs one operation and returns the parsed head and the body text. @param {any} env @param {string} kind @param {any} head @param {Uint8Array} [body] */
async function call(env, kind, head, body) {
  const handle = register(env);
  const id = await hostImports.bindingStart(handle, kind, "B", request(head, body));
  const answer = { head: JSON.parse(new TextDecoder().decode(hostImports.takeSchema(id))), body: new TextDecoder().decode(hostImports.takeBytes(id)) };
  hostImports.releaseResult(id);
  return answer;
}

const text = (/** @type {string} */ s) => new TextEncoder().encode(s);

describe("bindingStart: KV", () => {
  /** @param {Map<string, any>} store */
  const fakeKv = (store, calls = /** @type {any[]} */ ([])) => ({
    calls,
    get: async (/** @type {string} */ k, /** @type {string} */ type) => {
      calls.push(["get", k, type]);
      return store.has(k) ? text(store.get(k).value).buffer : null;
    },
    getWithMetadata: async (/** @type {string} */ k) => (store.has(k) ? { value: text(store.get(k).value).buffer, metadata: store.get(k).metadata ?? null } : { value: null, metadata: null }),
    put: async (/** @type {string} */ k, /** @type {ArrayBuffer} */ v, /** @type {any} */ o) => {
      calls.push(["put", k, o]);
      store.set(k, { value: new TextDecoder().decode(v), metadata: o.metadata });
    },
    delete: async (/** @type {string} */ k) => void store.delete(k),
    list: async (/** @type {any} */ o) => ({ keys: [...store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((name) => ({ name })), list_complete: true }),
  });

  test("get returns found with the bytes, or found false for a missing key", async () => {
    const env = { B: fakeKv(new Map([["a", { value: "héllo" }]])) };
    assert.deepEqual(await call(env, "kv", { op: "get", key: "a" }), { head: { found: true }, body: "héllo" });
    assert.deepEqual(await call(env, "kv", { op: "get", key: "zz" }), { head: { found: false }, body: "" });
  });

  test("put passes the body as an ArrayBuffer and only the options that were set", async () => {
    const store = new Map();
    const kv = fakeKv(store);
    const env = { B: kv };
    await call(env, "kv", { op: "put", key: "k", expirationTtl: 90, metadata: { a: 1 } }, text("value"));
    assert.deepEqual(kv.calls.at(-1), ["put", "k", { expirationTtl: 90, metadata: { a: 1 } }]);
    assert.equal(store.get("k").value, "value");
    await call(env, "kv", { op: "put", key: "k2" }, text(""));
    assert.deepEqual(kv.calls.at(-1), ["put", "k2", {}]);
  });

  test("getWithMetadata, delete and list", async () => {
    const env = { B: fakeKv(new Map([["a/1", { value: "x", metadata: { m: true } }], ["b/1", { value: "y" }]])) };
    assert.deepEqual((await call(env, "kv", { op: "getWithMetadata", key: "a/1" })).head, { found: true, metadata: { m: true } });
    assert.deepEqual((await call(env, "kv", { op: "list", prefix: "a/" })).head.keys, [{ name: "a/1", expiration: null, metadata: null }]);
    await call(env, "kv", { op: "delete", key: "a/1" });
    assert.deepEqual((await call(env, "kv", { op: "getWithMetadata", key: "a/1" })).head, { found: false });
  });

  test("a platform failure, an unknown operation and a missing binding are error answers, never rejections", async () => {
    const failing = { B: { get: async () => { throw new Error("KV GET failed: 429 Too Many Requests"); } } };
    assert.deepEqual((await call(failing, "kv", { op: "get", key: "a" })).head, { error: "KV GET failed: 429 Too Many Requests" });
    assert.match((await call({ B: fakeKv(new Map()) }, "kv", { op: "explode" })).head.error, /unknown kv operation/);
    assert.match((await call({}, "kv", { op: "get", key: "a" })).head.error, /binding B is not available/);
    assert.match((await call({ B: {} }, "nope", { op: "get" })).head.error, /unknown binding kind/);
  });
});

describe("bindingStart: R2", () => {
  const object = (/** @type {string} */ key, /** @type {string} */ body) => ({ key, size: body.length, etag: "e", uploaded: new Date(1000), httpMetadata: { contentType: "text/plain" }, customMetadata: { k: "v" }, arrayBuffer: async () => text(body).buffer });

  test("get and head describe the object; list asks for httpMetadata and customMetadata", async () => {
    const lists = /** @type {any[]} */ ([]);
    const env = {
      B: {
        get: async (/** @type {string} */ k) => (k === "a" ? object("a", "bytes") : null),
        head: async (/** @type {string} */ k) => (k === "a" ? object("a", "bytes") : null),
        put: async (/** @type {string} */ k, /** @type {ArrayBuffer} */ v, /** @type {any} */ o) => ({ ...object(k, new TextDecoder().decode(v)), httpMetadata: o.httpMetadata, customMetadata: o.customMetadata }),
        delete: async () => {},
        list: async (/** @type {any} */ o) => (lists.push(o), { objects: [object("a", "bytes")], truncated: false, delimitedPrefixes: ["p/"] }),
      },
    };
    const got = await call(env, "r2", { op: "get", key: "a" });
    assert.equal(got.body, "bytes");
    assert.deepEqual(got.head.object, { key: "a", size: 5, etag: "e", uploaded: 1000, contentType: "text/plain", customMetadata: { k: "v" } });
    assert.deepEqual((await call(env, "r2", { op: "get", key: "zz" })).head, { found: false });
    assert.equal((await call(env, "r2", { op: "head", key: "a" })).body, "");
    const put = await call(env, "r2", { op: "put", key: "n", contentType: "image/png", customMetadata: { x: "1" } }, text("abc"));
    assert.deepEqual([put.head.object.contentType, put.head.object.customMetadata, put.head.object.size], ["image/png", { x: "1" }, 3]);
    const list = await call(env, "r2", { op: "list", prefix: "p/", limit: 5, delimiter: "/" });
    assert.deepEqual(lists[0].include, ["httpMetadata", "customMetadata"]);
    assert.deepEqual([list.head.truncated, list.head.cursor, list.head.delimitedPrefixes], [false, null, ["p/"]]);
  });
});

describe("bindingStart: Queues", () => {
  test("send parses the JSON body and sets contentType json and the delay", async () => {
    const calls = /** @type {any[]} */ ([]);
    const env = { B: { send: async (/** @type {any} */ body, /** @type {any} */ o) => calls.push(["send", body, o]), sendBatch: async (/** @type {any} */ items, /** @type {any} */ o) => calls.push(["sendBatch", items, o]) } };
    await call(env, "queue", { op: "send" }, text('{"id":1}'));
    await call(env, "queue", { op: "send", delaySeconds: 30 }, text('"text"'));
    await call(env, "queue", { op: "sendBatch", lengths: [8, 1], delaySeconds: 5 }, text('{"id":2}3'));
    assert.deepEqual(calls[0], ["send", { id: 1 }, { contentType: "json" }]);
    assert.deepEqual(calls[1], ["send", "text", { contentType: "json", delaySeconds: 30 }]);
    assert.deepEqual(calls[2], ["sendBatch", [{ body: { id: 2 }, contentType: "json" }, { body: 3, contentType: "json" }], { delaySeconds: 5 }]);
  });
});
