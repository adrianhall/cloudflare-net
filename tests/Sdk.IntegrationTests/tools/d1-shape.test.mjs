// The host's D1 result shaping (host-imports.mjs): cell normalisation, column kinds and the small/large decision (32 rows, 8 KB of UTF-8 JSON).
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "node:test";
import { hostDir } from "./support.mjs";

const { d1Internals } = await import(pathToFileURL(join(hostDir, "host-imports.mjs")).href);
const { cell, columnKind, shapeResults, LARGE_ROWS, LARGE_BYTES } = d1Internals;
const decode = (/** @type {Uint8Array} */ b) => new TextDecoder().decode(b);
const result = (/** @type {Record<string, any>[]} */ rows) => ({ results: rows, meta: { changes: 0 } });
const meta = (/** @type {any} */ shaped) => shaped;

describe("cell", () => {
  test("null and undefined are null, booleans are 0/1, everything numeric or textual passes through", () => {
    assert.equal(cell(null), null);
    assert.equal(cell(undefined), null);
    assert.equal(cell(true), 1);
    assert.equal(cell(false), 0);
    assert.equal(cell(0), 0);
    assert.equal(cell(-1.5), -1.5);
    assert.equal(cell(""), "");
    assert.equal(cell("héllo"), "héllo");
  });

  test("blobs as arrays, ArrayBuffers and views become {$b: base64}", () => {
    assert.deepEqual(cell([1, 2, 255]), { $b: "AQL/" });
    assert.deepEqual(cell(new Uint8Array([1, 2, 255]).buffer), { $b: "AQL/" });
    assert.deepEqual(cell(new Uint8Array([0, 0, 1, 2, 255, 9]).subarray(2, 5)), { $b: "AQL/" });
    assert.deepEqual(cell([]), { $b: "" });
  });
});

describe("columnKind", () => {
  test("i: every value an int32", () => assert.equal(columnKind([1, -2147483648, 2147483647, 0]), "i"));
  test("d: numbers beyond int32 or fractional", () => {
    assert.equal(columnKind([1, 2147483648]), "d");
    assert.equal(columnKind([1.5, 2]), "d");
    assert.equal(columnKind([Number.MAX_SAFE_INTEGER]), "d");
  });
  test("s: strings, null allowed; an all-null column is s", () => {
    assert.equal(columnKind(["a", null, "b"]), "s");
    assert.equal(columnKind([null, null]), "s");
    assert.equal(columnKind([]), "s");
  });
  test("b: blobs, null allowed", () => assert.equal(columnKind([{ $b: "AQ==" }, null, { $b: "" }]), "b"));
  test("m: numbers with nulls (the int32 array cannot hold null), mixed types, objects that are not blobs", () => {
    assert.equal(columnKind([1, null, 3]), "m");
    assert.equal(columnKind([1.5, null]), "m");
    assert.equal(columnKind([1, "two"]), "m");
    assert.equal(columnKind(["a", { $b: "AQ==" }]), "m");
    assert.equal(columnKind([{ other: 1 }]), "m");
  });
});

describe("shapeResults: the small/large decision", () => {
  const rows = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({ id: i, name: `n${i}` }));

  test("up to 32 rows and 8 KB: the array-row JSON frame, columns in the first row's order", () => {
    const shaped = shapeResults([result(rows(LARGE_ROWS))]);
    assert.equal(decode(shaped.schema), "json\t1");
    const body = JSON.parse(decode(shaped.body));
    assert.deepEqual(body.results[0].columns, ["id", "name"]);
    assert.equal(body.results[0].rows.length, 32);
    assert.deepEqual(body.results[0].rows[3], [3, "n3"]);
    assert.deepEqual(shaped.columns, []);
  });

  test("33 rows: typed columns and a schema frame", () => {
    const shaped = shapeResults([result(rows(LARGE_ROWS + 1))]);
    assert.match(decode(shaped.schema), /^columns\t1\nR\t33\t2\t\{.*\}\nC\tid\ti\nC\tname\ts$/);
    assert.equal(shaped.body, null);
    assert.ok(shaped.columns[0] instanceof Int32Array);
    assert.deepEqual([...shaped.columns[0].slice(0, 3)], [0, 1, 2]);
    assert.equal(shaped.columns[1][32], "n32");
  });

  test("the row count is over all results of a batch", () => {
    assert.equal(decode(shapeResults([result(rows(16)), result(rows(16))]).schema), "json\t2");
    assert.match(decode(shapeResults([result(rows(16)), result(rows(17))]).schema), /^columns\t2/);
  });

  /** One row with one text cell padded so the JSON frame is exactly `bytes` long. @param {number} bytes */
  function frameOf(bytes) {
    const empty = shapeResults([result([{ s: "" }])]).body.length;
    return result([{ s: "x".repeat(bytes - empty) }]);
  }

  test("exactly 8,192 bytes of JSON is still small; one byte more is large", () => {
    const at = shapeResults([frameOf(LARGE_BYTES)]);
    assert.equal(at.body.length, LARGE_BYTES);
    assert.equal(decode(at.schema), "json\t1");
    assert.match(decode(shapeResults([frameOf(LARGE_BYTES + 1)]).schema), /^columns/);
  });

  test("the threshold counts UTF-8 bytes: few rows of non-ASCII text cross 8 KB while their UTF-16 length does not", () => {
    const text = "€".repeat(2600); // 2,600 UTF-16 units, 7,800 UTF-8 bytes per row
    const two = shapeResults([result([{ t: text }, { t: text }])]); // 15,600 bytes of text, 5,200 units
    assert.ok(JSON.stringify({ results: [{ rows: [[text], [text]] }] }).length < LARGE_BYTES, "under 8,192 UTF-16 units");
    assert.match(decode(two.schema), /^columns/, "over 8,192 UTF-8 bytes, so typed columns");
    const one = shapeResults([result([{ t: "€".repeat(2000) }])]); // 6,000 bytes
    assert.equal(decode(one.schema), "json\t1");
  });
});

describe("shapeResults: typed columns", () => {
  /** @param {number} extra */
  const many = (extra = 0) => Array.from({ length: LARGE_ROWS + 1 + extra }, (_, i) => ({ i, d: i + 0.5, s: i % 4 === 0 ? null : `s${i}`, b: i % 2 === 0 ? [i, 255] : null, big: i === 0 ? 3000000000 : i, n: i % 3 === 0 ? null : i, flag: i % 2 === 0, text: "t" }));

  test("every kind on the large path: i d s b m, nulls kept, blobs as base64 strings, booleans as integers", () => {
    const shaped = shapeResults([result(many())]);
    const lines = decode(shaped.schema).split("\n");
    assert.deepEqual(lines.slice(2), ["C\ti\ti", "C\td\td", "C\ts\ts", "C\tb\tb", "C\tbig\td", "C\tn\tm", "C\tflag\ti", "C\ttext\ts"].slice(0));
    const [i, d, s, b, big, n, flag] = shaped.columns;
    assert.ok(i instanceof Int32Array && flag instanceof Int32Array && d instanceof Float64Array && big instanceof Float64Array);
    assert.equal(d[1], 1.5);
    assert.equal(big[0], 3000000000);
    assert.deepEqual([s[0], s[1], s[4]], [null, "s1", null]);
    assert.deepEqual([b[0], b[1], b[2]], ["AP8=", null, "Av8="]);
    assert.deepEqual([n[0], n[1], n[3]].map((v) => JSON.parse(v)), [null, 1, null]);
    assert.deepEqual([...flag.slice(0, 4)], [1, 0, 1, 0]);
  });

  test("a column name with a tab or newline cannot break the schema frame", () => {
    const shaped = shapeResults([result(Array.from({ length: LARGE_ROWS + 1 }, (_, i) => ({ "a\tb\nc": i })))]);
    assert.match(decode(shaped.schema), /\nC\ta b c\ti$/);
  });

  test("an empty result has no columns and is small", () => {
    const shaped = shapeResults([result([])]);
    assert.equal(decode(shaped.schema), "json\t1");
    assert.deepEqual(JSON.parse(decode(shaped.body)).results[0].columns, []);
    assert.equal(meta(shaped).kind, "d1");
  });
});
