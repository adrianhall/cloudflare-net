// cfw-scan: tokenizer, rules, pinned allow list (spec §6.1 rule 1; MT-LOADER-PATCH scan cases).
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { spawnSync } from "node:child_process";
import { tempDir, tool, toolsDir } from "./support.mjs";

const scan = await tool("cfw-scan.mjs");
const rules = (/** @type {string} */ src) => scan.scanSource(src).map((f) => f.rule);

describe("rules", () => {
  test("every forbidden construct is found", () => {
    assert.deepEqual(rules('eval("1")'), ["eval"]);
    assert.ok(rules("new Function('return 1')").includes("new-Function"));
    assert.ok(rules("WebAssembly.compile(b)").includes("WebAssembly.compile"));
    assert.ok(rules("WebAssembly.compileStreaming(r)").includes("compileStreaming"));
    assert.ok(rules("new WebAssembly.Module(bytes)").includes("new-WebAssembly.Module"));
    assert.ok(rules("WebAssembly.instantiate(bytes, i)").includes("WebAssembly.instantiate"));
    assert.deepEqual(rules("import(url)"), ["dynamic-import-nonliteral"]);
    assert.deepEqual(rules('setTimeout("alert(1)", 1)'), ["setTimeout-string"]);
  });

  test("node-builtin-import flags literal Node specifiers and nothing else", () => {
    for (const spec of ["process", "fs", "url", "module", "node:fs", "node:module"]) assert.ok(rules(`import("${spec}")`).includes("node-builtin-import"), spec);
    assert.ok(rules('import(/*! webpackIgnore: true */"process")').includes("node-builtin-import"));
    assert.deepEqual(rules('import("./local.js")'), []);
  });

  test("comments are not scanned, strings are", () => {
    assert.deepEqual(rules("// eval(1)\n/* new Function() */ const x = 1;"), []);
    assert.deepEqual(rules('const s = "/* not a comment"; eval(1)'), ["eval"]);
  });

  test("regex literals and template literals do not confuse the tokenizer", () => {
    assert.deepEqual(rules("const r = /\\/\\*/g; const t = `a ${ 1 + 2 } b`; eval(1)"), ["eval"]);
    assert.deepEqual(rules("const t = `${ `${ 1 }` }`; eval(2)"), ["eval"]);
    assert.deepEqual(rules("const d = a / b; /* c */ eval(3)"), ["eval"]);
  });

  test("a tokenizer that loses sync yields scan-error", () => {
    assert.ok(rules('const s = "unterminated\n').includes("scan-error"));
    assert.ok(rules("/* never closed").includes("scan-error"));
    assert.ok(rules("const t = `never closed").includes("scan-error"));
  });
});

describe("allow list pinned by count", () => {
  test("a reviewed site is accepted; a second site of the same kind is a finding", () => {
    const t = tempDir();
    try {
      mkdirSync(join(t.dir, "dotnet"));
      writeFileSync(join(t.dir, "dotnet/a.js"), "const x = WebAssembly.instantiate(m, i);\n");
      const entry = { file: "dotnet/a.js", rule: "WebAssembly.instantiate", contains: "WebAssembly.instantiate(", count: 1, reason: "reviewed" };
      const ok = scan.scanPaths([t.dir], { allowEntries: [entry], cwd: t.dir });
      assert.equal(ok.findings.length, 0);
      assert.equal(ok.accepted.length, 1);
      writeFileSync(join(t.dir, "dotnet/a.js"), "const x = WebAssembly.instantiate(m, i);\nconst y = WebAssembly.instantiate(m2, i);\n");
      const two = scan.scanPaths([t.dir], { allowEntries: [entry], cwd: t.dir });
      assert.ok(two.findings.some((f) => f.rule === "allow-list-count"), JSON.stringify(two.findings));
    } finally {
      t.remove();
    }
  });

  test("an allow entry whose site vanished is a finding too", () => {
    const t = tempDir();
    try {
      mkdirSync(join(t.dir, "dotnet"));
      writeFileSync(join(t.dir, "dotnet/a.js"), "const x = 1;\n");
      const r = scan.scanPaths([t.dir], { allowEntries: [{ file: "dotnet/a.js", rule: "eval", contains: "eval(", count: 1 }], cwd: t.dir });
      assert.ok(r.findings.some((f) => f.rule === "allow-list-count"));
    } finally {
      t.remove();
    }
  });
});

describe("CLI", () => {
  test("canonical CFW2004 lines, exit codes, and the missing allow list for an unknown runtime", () => {
    const t = tempDir();
    try {
      writeFileSync(join(t.dir, "x.mjs"), "eval(1)\n");
      const bad = spawnSync("node", [join(toolsDir, "cfw-scan.mjs"), t.dir, "--runtime", "11.0.0"], { encoding: "utf8", timeout: 30000 });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /x\.mjs\(1,1\): error CFW2004: \[eval\]/);
      const unknown = spawnSync("node", [join(toolsDir, "cfw-scan.mjs"), t.dir, "--runtime", "99.0.0"], { encoding: "utf8", timeout: 30000 });
      assert.match(unknown.stderr, /error CFW2008: runtime 99\.0\.0 is not in the tested list/);
      assert.equal(unknown.status, 1);
      assert.equal(spawnSync("node", [join(toolsDir, "cfw-scan.mjs")], { encoding: "utf8", timeout: 30000 }).status, 2);
    } finally {
      t.remove();
    }
  });
});
