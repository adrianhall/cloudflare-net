import { test } from "node:test";
import assert from "node:assert/strict";

process.env.CLOUDFLARE_API_TOKEN = "test-token-not-real";
const { percentile, summarize, parseCurlOutput, CURL_WRITE_OUT, reduceEvent, matchRunEvents } = await import("../lib/measure.mjs");

test("percentile interpolates and ignores non-finite values", () => {
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5);
  assert.equal(percentile([5, NaN, 1], 100), 5);
  assert.ok(Number.isNaN(percentile([], 50)));
  // n = 10: p95 sits at rank 8.55 (0-based), between the 9th and 10th value
  assert.ok(Math.abs(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 100], 95) - 59.05) < 1e-9);
});

test("summarize reports n, min, p50, p95, max, mean", () => {
  assert.deepEqual(summarize([2, 4, 6]), { n: 3, min: 2, p50: 4, p95: 5.8, max: 6, mean: 4 });
});

test("parseCurlOutput splits body and converts timings to ms", () => {
  const trailer = '{"status":200,"namelookup":0.0,"connect":0.05,"appconnect":0.12,"pretransfer":0.12,"starttransfer":0.3,"total":0.31,"remoteIp":"1.2.3.4"}';
  const r = parseCurlOutput(`hello\n__TIMINGS__${trailer}`);
  assert.equal(r.body, "hello");
  assert.equal(r.timings.status, 200);
  assert.equal(r.timings.ttfbMs, 300);
  assert.equal(r.timings.ttfbAfterTlsMs, 180);
  assert.equal(r.timings.totalMs, 310);
  assert.ok(CURL_WRITE_OUT.includes("__TIMINGS__"));
  assert.equal(parseCurlOutput("no trailer").timings, null);
});

const raw = (over) => ({ timestamp: 1, $metadata: { requestId: "r", trigger: "t" }, $workers: { eventType: "fetch", executionModel: "stateless", cpuTimeMs: 3, wallTimeMs: 9, ...over } });

test("reduceEvent keeps the fields the harness uses", () => {
  const e = reduceEvent(raw({ scriptVersion: { id: "v1" }, event: { search: { rid: "abc" }, request: { cf: { colo: "AMS" } } } }));
  assert.deepEqual([e.rid, e.colo, e.scriptVersion, e.cpuTimeMs, e.wallTimeMs], ["abc", "AMS", "v1", 3, 9]);
});

test("matchRunEvents pairs the Worker event by rid and the DO event by DO id (earliest, right event type)", () => {
  const evs = [
    reduceEvent(raw({ event: { search: { rid: "x1" } } })),
    reduceEvent({ ...raw({ eventType: "jsrpc", executionModel: "durableObject", entrypoint: "Counter", durableObjectId: "D1", cpuTimeMs: 90 }), timestamp: 5 }),
    reduceEvent({ ...raw({ eventType: "jsrpc", executionModel: "durableObject", entrypoint: "Counter", durableObjectId: "D1", cpuTimeMs: 1 }), timestamp: 9 }),
    reduceEvent(raw({ eventType: "jsrpc", executionModel: "durableObject", durableObjectId: "D2", cpuTimeMs: 77 })),
  ];
  const m = matchRunEvents(evs, { rid: "x1", doId: "D1" });
  assert.equal(m.worker.rid, "x1");
  assert.equal(m.durableObject.cpuTimeMs, 90);
  assert.equal(matchRunEvents(evs, { rid: "nope", doId: "D1", mode: "fetch" }).durableObject, null);
});
