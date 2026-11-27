// DEC-73 hardening: lending tokens (<isolate>:<holder>:<nonce>), park attribution (only the current holder's own token parks it) and the cap on a park of an
// outbound call. Pure functions of host-scheduler.mjs, so Node can run them.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { hostDir } from "./support.mjs";

const { activeTime, beginPark, canLendTo, isHolderToken, newHolder, newNonce } = await import(pathToFileURL(join(hostDir, "host-scheduler.mjs")).href);
const ISOLATE = "a1b2c3d4";
const holder = (id = "f12", nonce = "0123456789abcdef0123456789abcdef") => newHolder(ISOLATE, id, 1000, nonce);

/** A manual clock and timer, so the cap is exercised without waiting. */
function clock() {
  let now = 1000;
  /** @type {{ at: number, fn: () => void, cancelled: boolean }[]} */
  const timers = [];
  return {
    now: () => now,
    setTimer: (/** @type {() => void} */ fn, /** @type {number} */ ms) => {
      const t = { at: now + ms, fn, cancelled: false };
      timers.push(t);
      return t;
    },
    clearTimer: (/** @type {{ cancelled: boolean }} */ t) => void (t.cancelled = true),
    advance(/** @type {number} */ ms) {
      now += ms;
      for (const t of timers) if (!t.cancelled && t.at <= now) {
        t.cancelled = true;
        t.fn();
      }
    },
    pending: () => timers.filter((t) => !t.cancelled).length,
  };
}

describe("tokens", () => {
  test("a token is <isolate>:<holder>:<nonce>, and every holder gets its own random nonce", () => {
    const a = newHolder(ISOLATE, "f1", 0);
    const b = newHolder(ISOLATE, "f1", 0);
    assert.match(a.token, /^a1b2c3d4:f1:[0-9a-f]{32}$/);
    assert.notEqual(a.token, b.token, "the same holder id with a fresh nonce is a different token");
    assert.match(newNonce(), /^[0-9a-f]{32}$/);
  });

  test("the current holder's own token is accepted", () => {
    const h = holder();
    assert.equal(isHolderToken(h, h.token, ISOLATE), true);
  });

  test("a forged token is refused: the right isolate and holder with a guessed nonce, a bare holder id, junk, a non-string", () => {
    const h = holder();
    for (const forged of [`${ISOLATE}:f12:ffffffffffffffffffffffffffffffff`, `${ISOLATE}:f12:0123456789abcdef0123456789abcdee`, "f12", `${ISOLATE}:f12`, `${ISOLATE}:f12:short`, "", "::", `${h.token}:extra`, `${h.token} `, null, undefined, 12, {}]) {
      assert.equal(isHolderToken(h, forged, ISOLATE), false, String(forged));
    }
  });

  test("a token of another isolate is refused even with the right holder and nonce (simulated: the other isolate id in front)", () => {
    const h = holder();
    assert.equal(isHolderToken(h, `deadbeef:${h.id}:${h.token.split(":")[2]}`, ISOLATE), false);
    const foreign = newHolder("deadbeef", "f12", 0, "0123456789abcdef0123456789abcdef");
    assert.equal(isHolderToken(h, foreign.token, ISOLATE), false, "a holder of another isolate with the same id and nonce is not this holder");
  });

  test("a stale token is refused: a later holder with the same id (a new nonce), or the same holder once it is done", () => {
    const first = holder("f12", "11111111111111111111111111111111");
    const later = holder("f12", "22222222222222222222222222222222");
    assert.equal(isHolderToken(later, first.token, ISOLATE), false);
    later.done = true;
    assert.equal(isHolderToken(later, later.token, ISOLATE), false, "a finished holder lends nothing");
    assert.equal(isHolderToken(null, first.token, ISOLATE), false, "nobody holds the lock");
  });

  test("a client-supplied header value is never a token (the header carries what a client invents)", () => {
    const h = holder("f3");
    for (const fromClient of ["f3", "f3:f3:f3", `${ISOLATE}:f3:00000000000000000000000000000000`, "1", "*"]) assert.equal(isHolderToken(h, fromClient, ISOLATE), false);
  });
});

describe("lending", () => {
  test("a call is lent the ticket only with the holder's token AND an outstanding outbound call", () => {
    const h = holder();
    assert.equal(canLendTo(h, h.token, ISOLATE), false, "the holder is not parked on an outbound call");
    h.outbound = 1;
    assert.equal(canLendTo(h, h.token, ISOLATE), true);
    assert.equal(canLendTo(h, `${ISOLATE}:f12:ffffffffffffffffffffffffffffffff`, ISOLATE), false, "forged");
    assert.equal(canLendTo(h, `other:f12:${h.token.split(":")[2]}`, ISOLATE), false, "another isolate");
    assert.equal(canLendTo(h, h.token, ISOLATE, true), false, "lending switched off (the negative control)");
    assert.equal(canLendTo(null, h.token, ISOLATE), false);
  });
});

describe("park attribution", () => {
  test("the holder's own token parks it and the callee gets the token back", () => {
    const c = clock();
    const h = holder();
    const park = beginPark(h, h.token, ISOLATE, { capMs: 0, ...c });
    assert.equal(park?.token, h.token);
    assert.deepEqual([h.outbound, h.parked, h.parkedSince], [1, 1, 1000]);
    c.advance(500);
    park?.end();
    assert.deepEqual([h.outbound, h.parked, h.parkedSince, h.parkedMs], [0, 0, 0, 500]);
  });

  test("an unlocked caller (no token), a stale token and a forged token park nothing and forward no token", () => {
    const c = clock();
    const h = holder();
    for (const token of [null, undefined, "", `${ISOLATE}:f12:ffffffffffffffffffffffffffffffff`, "f12", `${ISOLATE}:f99:${h.token.split(":")[2]}`]) {
      assert.equal(beginPark(h, token, ISOLATE, { capMs: 30000, ...c }), null, String(token));
    }
    assert.deepEqual([h.outbound, h.parked, h.parkedSince, h.parkedMs], [0, 0, 0, 0], "the current holder's accounting is untouched");
    assert.equal(c.pending(), 0, "no cap timer was started");
    assert.equal(beginPark(null, h.token, ISOLATE, { capMs: 0, ...c }), null, "nobody holds the lock: fire-and-forget after release");
  });

  test("a call from a holder that has already finished (work continuing after the release) parks nothing", () => {
    const c = clock();
    const released = holder("f1", "11111111111111111111111111111111");
    const current = holder("f2", "22222222222222222222222222222222");
    assert.equal(beginPark(current, released.token, ISOLATE, { capMs: 0, ...c }), null, "the old invocation's token is not the current holder's");
    assert.equal(current.parked, 0);
  });
});

describe("the cap on a park of an outbound call", () => {
  test("past the cap the parked time counts as active again; the call stays outstanding so lending still works", () => {
    const c = clock();
    const h = holder();
    let capped = 0;
    const park = beginPark(h, h.token, ISOLATE, { capMs: 30000, onCap: () => capped++, ...c });
    c.advance(29999);
    assert.equal(capped, 0);
    assert.equal(activeTime(h, c.now()), 0, "still within the cap: all parked");
    c.advance(1);
    assert.equal(capped, 1, "the cap was reported once");
    assert.equal(h.parked, 0, "the park no longer counts");
    assert.equal(h.outbound, 1, "the outbound call is still outstanding");
    assert.equal(canLendTo(h, h.token, ISOLATE), true, "a callee can still be lent the ticket");
    assert.equal(h.parkedMs, 30000);
    c.advance(10000);
    assert.equal(activeTime(h, c.now()), 10000, "the time after the cap is active: the hold timeout applies to it");
    park?.end();
    assert.deepEqual([h.outbound, h.parked, h.parkedSince, h.parkedMs], [0, 0, 0, 30000], "ending after the cap does not count the park twice");
  });

  test("a call that ends before the cap clears its timer and keeps the full parked time", () => {
    const c = clock();
    const h = holder();
    const park = beginPark(h, h.token, ISOLATE, { capMs: 30000, ...c });
    assert.equal(c.pending(), 1);
    c.advance(1200);
    park?.end();
    park?.end();
    assert.equal(c.pending(), 0);
    c.advance(60000);
    assert.deepEqual([h.outbound, h.parked, h.parkedMs], [0, 0, 1200], "ending twice counts once");
  });

  test("an uncapped park (a Workflow step, P4) never expires", () => {
    const c = clock();
    const h = holder();
    const park = beginPark(h, h.token, ISOLATE, { capMs: 0, ...c });
    assert.equal(c.pending(), 0);
    c.advance(3_600_000);
    assert.equal(h.parked, 1);
    assert.equal(activeTime(h, c.now()), 0);
    park?.end();
  });

  test("two overlapping parks are capped on their own: the tree counts as parked while any capped-or-not call still counts", () => {
    const c = clock();
    const h = holder();
    const a = beginPark(h, h.token, ISOLATE, { capMs: 1000, ...c });
    c.advance(600);
    const b = beginPark(h, h.token, ISOLATE, { capMs: 1000, ...c });
    assert.equal(h.parked, 2);
    c.advance(400); // a hits its cap
    assert.deepEqual([h.outbound, h.parked], [2, 1]);
    assert.equal(h.parkedSince, 1000, "one call still counts and the single logical call is parked (parked >= logical)");
    c.advance(600); // b hits its cap
    assert.deepEqual([h.outbound, h.parked, h.parkedSince, h.parkedMs], [2, 0, 0, 1600]);
    a?.end();
    b?.end();
    assert.deepEqual([h.outbound, h.parked], [0, 0]);
  });
});
