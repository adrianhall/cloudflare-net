import { test } from "node:test";
import assert from "node:assert/strict";
import { scanSource } from "../cli/cfw-scan.mjs";

const rules = (src) => scanSource(src).map((f) => f.rule);

test("codegen inside line and block comments is ignored", () => {
  assert.deepEqual(rules("// eval(x)\n/* new Function('a') */ var a = 1;"), []);
});

test("a ' // ' inside a string does not hide real code after it (old heuristic bug)", () => {
  assert.deepEqual(rules('var s = "a // b"; eval(x);'), ["eval"]);
  assert.deepEqual(rules("var s = 'http://x'; new Function('y');"), ["new-Function", "Function-call"]);
});

test("a regex literal containing // does not start a comment", () => {
  assert.deepEqual(rules("var r = /\\/\\//; eval(x);"), ["eval"]);
  assert.deepEqual(rules("var r = /[/]\\//g; eval(x);"), ["eval"]);
});

test("template literals, including nested expressions, are skipped correctly", () => {
  assert.deepEqual(rules("var t = `// not a comment ${ a + `b // ${c}` }`; eval(x);"), ["eval"]);
});

test("division is not mistaken for a regex", () => {
  assert.deepEqual(rules("var q = a / b / c; eval(d); // trailing eval(e)"), ["eval"]);
});

test("literal import() is fine, non-literal import() is flagged even after a comment", () => {
  assert.deepEqual(rules('import(/* x */ "node:fs");'), []);
  assert.deepEqual(rules("import(/* x */ spec);"), ["dynamic-import-nonliteral"]);
});

test("the scanner reports when it loses sync instead of guessing", () => {
  assert.ok(rules('var s = "unterminated\nvar t = 1;').includes("scan-error"));
  assert.ok(rules("/* never closed").includes("scan-error"));
});
