// MT-LEDGER: the ledger check accepts the reviewed set and rejects an unreviewed assembly, a wrong sample and growth beyond the tolerance.
import assert from "node:assert/strict";
import { test } from "node:test";
import { check } from "../ledger-check.mjs";

const ledger = {
  tolerance: 0.25,
  samples: { S: { totalBytes: 1000 } },
  assemblies: { A: { reason: "r", samples: ["S"], measured: { S: 100 } }, B: { reason: "r", samples: ["T"] } },
};
const m = (/** @type {Record<string, number>} */ assemblies, total = 1000) => ({ S: { total: { bytes: total }, assemblies } });

test("a reviewed set within tolerance passes", () => assert.deepEqual(check(ledger, m({ A: 120 })), []));
test("an unreviewed assembly fails", () => assert.match(check(ledger, m({ A: 100, C: 5 }))[0], /C .*not in the ledger/));
test("an assembly listed for another sample fails", () => assert.match(check(ledger, m({ B: 5 }))[0], /only for T/));
test("growth beyond the tolerance fails", () => {
  assert.match(check(ledger, m({ A: 126 }))[0], /grew from 100 to 126/);
  assert.match(check(ledger, m({ A: 100 }, 1300))[0], /total grew/);
});
