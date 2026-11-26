// DEC-73 accounting: parked time of a lock holder's call tree does not count toward the hold timeout; active time does.
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { hostDir } from "./support.mjs";

const { activeTime, updateParked } = await import(pathToFileURL(join(hostDir, "host-scheduler.mjs")).href);
const holder = (since = 1000) => ({ since, logical: 1, parked: 0, parkedSince: 0, parkedMs: 0 });

describe("call-tree accounting", () => {
  test("a holder that never parks is active for its whole wall time", () => {
    const h = holder();
    assert.equal(activeTime(h, 1500), 500);
  });

  test("while the only logical call is parked on an outbound call the time is excluded, also while the park is still in progress", () => {
    const h = holder();
    h.parked = 1;
    updateParked(h, 1100); // parks at 1100
    assert.equal(activeTime(h, 1700), 100, "600 ms of the 700 are parked");
    h.parked = 0;
    updateParked(h, 1700); // resumes
    assert.equal(h.parkedMs, 600);
    assert.equal(activeTime(h, 1800), 200);
  });

  test("a lent child keeps the tree active: the parent parked while the child runs is not a parked tree", () => {
    const h = holder();
    h.parked = 1; // the parent waits for the child ...
    h.logical = 2; // ... which was lent the ticket and runs managed code
    updateParked(h, 1100);
    assert.equal(h.parkedSince, 0);
    assert.equal(activeTime(h, 2000), 1000, "the child's own time counts: a hung child is still caught by the hold timeout");
  });

  test("when the child itself parks on another outbound call the whole tree is parked", () => {
    const h = holder();
    h.logical = 2;
    h.parked = 2; // parent on the child, child on a deeper call
    updateParked(h, 1200);
    assert.equal(h.parkedSince, 1200);
    assert.equal(activeTime(h, 1700), 200);
    h.parked = 1; // the deeper call returned: the child runs again
    updateParked(h, 1700);
    assert.equal(h.parkedMs, 500);
    h.logical = 1; // the child finished
    h.parked = 0;
    updateParked(h, 1800);
    assert.equal(activeTime(h, 1900), 400);
  });

  test("two outstanding calls of one logical call count once toward parking; the park ends with the last", () => {
    const h = holder();
    h.parked = 2;
    updateParked(h, 1100);
    h.parked = 1;
    updateParked(h, 1200);
    assert.notEqual(h.parkedSince, 0, "one call is still outstanding: the caller is still parked");
    h.parked = 0;
    updateParked(h, 1300);
    assert.equal(h.parkedMs, 200);
  });
});
