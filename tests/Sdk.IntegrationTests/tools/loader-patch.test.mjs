// MT-LOADER-PATCH (spec §14.6, DEC-64): exact counts per tested version, mutated-fixture CFW2011, post-conditions, A1-A9 negative controls,
// the capture lint, and the untested-version policy (CFW2008).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { FRAMEWORK, fileOf, hostDir, mutatedPublish, publishDir, toolsDir, tool } from "./support.mjs";

const stageModule = await tool("cfw-stage.mjs");
const patches = await tool("patches.mjs");
const have = Boolean(publishDir);
const tested = have ? JSON.parse(readFileSync(join(toolsDir, "data/tested-runtimes.json"), "utf8")) : { counts: {} };
const baseOptions = (/** @type {{ publishDir: string, out: string }} */ m, extra = {}) => ({ publishDir: m.publishDir, out: m.out, runtimeVersion: "11.0.0", hostDir, ...extra });

/** Replaces the first match of a pattern with a comment so the count drops by one. */
function removeFirst(/** @type {string} */ text, /** @type {string | RegExp} */ pattern) {
  if (pattern instanceof RegExp) return text.replace(new RegExp(pattern.source, pattern.flags.replace("g", "")), "/*gone*/");
  return text.replace(pattern, "/*gone*/");
}

describe("patch counts on the tested runtime", { skip: !have }, () => {
  test("the real publish output stages with every exact count of 11.0.0", () => {
    const m = mutatedPublish(() => {});
    try {
      const r = stageModule.stage(baseOptions(m));
      assert.deepEqual(r.errors, []);
      const counts = tested.counts["11.0.0"];
      for (const [id, n] of Object.entries(counts)) assert.ok(r.patchLog.some((l) => l.startsWith(`${id}:`) && l.endsWith(`:${n}`)), `${id} should have run with count ${n}: ${r.patchLog.join(" ")}`);
    } finally {
      m.remove();
    }
  });

  for (const p of patches.PATCHES) {
    test(`${p.id} (${p.name}): one match fewer than expected is CFW2011 naming the patch and file`, () => {
      const m = mutatedPublish((edit) => edit(fileOf(p.file), (t) => removeFirst(t, p.pattern)));
      try {
        const expected = tested.counts["11.0.0"][p.id];
        const r = stageModule.stage(baseOptions(m));
        if (expected === 0) return; // nothing to remove: P5b is covered by the injected-construct test below
        assert.ok(r.errors.some((e) => e.code === "CFW2011" && e.message.includes(`patch ${p.id}`) && e.message.includes(p.file)), JSON.stringify(r.errors));
      } finally {
        m.remove();
      }
    });
  }

  test("P5b: a literal Node import() appearing in dotnet.runtime.js (the .NET 10 shape) is CFW2011", () => {
    const m = mutatedPublish((edit) => edit(fileOf("dotnet.runtime.js"), (t) => t + '\n;import(/*! webpackIgnore: true */"process");\n'));
    try {
      const r = stageModule.stage(baseOptions(m));
      assert.ok(r.errors.some((e) => e.code === "CFW2011" && e.message.includes("patch P5b") && e.message.includes("expected 0")), JSON.stringify(r.errors));
    } finally {
      m.remove();
    }
  });

  test("B1: a boot config whose asset entries no longer match the imports is CFW2011", () => {
    const m = mutatedPublish((edit) => edit(`${FRAMEWORK}/dotnet.js`, (t) => t.replace('"resolvedUrl": ', '"resolvedUrl":')));
    try {
      const r = stageModule.stage(baseOptions(m));
      assert.ok(r.errors.some((e) => e.code === "CFW2011" && e.message.includes("patch B1")), JSON.stringify(r.errors));
    } finally {
      m.remove();
    }
  });
});

describe("scheduler-hook assertions A1-A9 negative controls", { skip: !have }, () => {
  for (const a of patches.ASSERTIONS) {
    test(`${a.id} (${a.name}) fails with CFW2011 when its layout changes`, () => {
      const m = mutatedPublish((edit) => edit(fileOf(a.file), (t) => removeFirst(t, new RegExp(a.pattern))));
      try {
        const r = stageModule.stage(baseOptions(m));
        assert.ok(r.errors.some((e) => e.code === "CFW2011" && e.message.includes(`assertion ${a.id}`) && e.message.includes(a.file)), JSON.stringify(r.errors));
      } finally {
        m.remove();
      }
    });
  }
});

describe("post-conditions", { skip: !have }, () => {
  const cases = [
    ["no new Function in runtime", "dotnet.runtime.js", ';new Function("a","return 1");'],
    ["no new WebAssembly.Module in runtime", "dotnet.runtime.js", ";new WebAssembly.Module(x);"],
    ["no byte-compile in loader", "dotnet.js", ";WebAssembly.compile(x);"],
    ["no Node import() in glue", "dotnet.native.js", ';import("node:module");'],
  ];
  for (const [id, file, injected] of cases) {
    test(`"${id}" fails with CFW2011`, () => {
      const m = mutatedPublish((edit) => edit(fileOf(file), (t) => t + "\n" + injected + "\n"));
      try {
        const r = stageModule.stage(baseOptions(m));
        assert.ok(r.errors.some((e) => e.code === "CFW2011" && e.message.includes(`post-condition "${id}"`)), JSON.stringify(r.errors));
      } finally {
        m.remove();
      }
    });
  }
});

describe("untested runtime versions (CFW2008)", { skip: !have }, () => {
  test("an untested servicing release with baseline counts proceeds with a CFW2008 warning", () => {
    const m = mutatedPublish(() => {});
    try {
      const r = stageModule.stage(baseOptions(m, { runtimeVersion: "11.0.3" }));
      assert.deepEqual(r.errors, []);
      assert.ok(r.warnings.some((w) => w.code === "CFW2008"));
    } finally {
      m.remove();
    }
  });

  test("an untested servicing release whose counts differ from the baseline is CFW2011", () => {
    const m = mutatedPublish((edit) => edit(fileOf("dotnet.runtime.js"), (t) => removeFirst(t, "new WebAssembly.Module(")));
    try {
      const r = stageModule.stage(baseOptions(m, { runtimeVersion: "11.0.3" }));
      assert.ok(r.errors.some((e) => e.code === "CFW2011" && e.message.includes("patch P4")), JSON.stringify(r.errors));
    } finally {
      m.remove();
    }
  });

  test("an untested major.minor is a CFW2008 error", () => {
    const m = mutatedPublish(() => {});
    try {
      const r = stageModule.stage(baseOptions(m, { runtimeVersion: "12.0.0" }));
      assert.deepEqual(r.errors.map((e) => e.code), ["CFW2008"]);
    } finally {
      m.remove();
    }
  });

  test("CloudflareAllowUntestedRuntime downgrades it to a warning, skips the counts and keeps the post-conditions fatal", () => {
    const ok = mutatedPublish((edit) => edit(fileOf("dotnet.runtime.js"), (t) => removeFirst(t, "new WebAssembly.Module(") + "\n" + 'new WebAssembly.Module(y)'));
    try {
      // P4 would have 3 matches (2 + the injected one); with counts skipped the replacement still removes them all.
      const r = stageModule.stage(baseOptions(ok, { runtimeVersion: "12.0.0", allowUntested: true }));
      assert.deepEqual(r.errors, [], JSON.stringify(r.errors));
      assert.ok(r.warnings.some((w) => w.code === "CFW2008"));
    } finally {
      ok.remove();
    }
    const bad = mutatedPublish((edit) => edit(fileOf("dotnet.runtime.js"), (t) => t + ';new Function("a","b");'));
    try {
      const r = stageModule.stage(baseOptions(bad, { runtimeVersion: "12.0.0", allowUntested: true }));
      assert.ok(r.errors.some((e) => e.code === "CFW2011" && e.message.includes("post-condition")), JSON.stringify(r.errors));
    } finally {
      bad.remove();
    }
  });

  test("classifyRuntime", () => {
    assert.deepEqual(patches.classifyRuntime("11.0.0", ["11.0.0"]), { status: "tested", baseline: "11.0.0" });
    assert.equal(patches.classifyRuntime("11.0.7", ["11.0.0", "11.0.2"]).baseline, "11.0.2");
    assert.equal(patches.classifyRuntime("10.0.9", ["11.0.0"]).status, "untested-major-minor");
  });
});

describe("capture lint (DEC-64 (c))", () => {
  test("the shipped patch set passes", () => {
    const failed = patches.lintPatches(patches.PATCHES).filter((r) => r.status === "FAIL");
    assert.deepEqual(failed, []);
  });

  test("S1's original P2 and P3 (hard-coded minified names) fail", () => {
    const s1P2 = `let n;{const e=await o.arrayBuffer();if(!(e instanceof WebAssembly.Module))throw new Error("cfw: must be a Module");n=e}`;
    const s1P3 = 'cfwNoCompile("proxy",a)';
    const result = patches.lintPatches([
      { id: "S1-P2", file: "dotnet.js", pattern: "", replacement: s1P2 },
      { id: "S1-P3", file: "dotnet.runtime.js", pattern: "", replacement: s1P3 },
    ]);
    assert.deepEqual(result.map((r) => r.status), ["FAIL", "FAIL"]);
    assert.ok(result[0].hardCoded.includes("o") && result[1].hardCoded.includes("a"));
  });

  test("captures, strings and dotted names are not flagged", () => {
    assert.deepEqual(patches.hardCodedShortIdentifiers('let $1;{const cfwBuf=await $2.arrayBuffer();throw new Error("a b c")}'), []);
  });
});

describe("captured identifiers (S11: a hard-coded minified name passed its count and broke the first request)", () => {
  // Shapes of the 11.0.0 loader, with every minified identifier renamed: the patched output must use the fixture's own names.
  const loader = [
    'let QQ;if("function"==typeof WebAssembly.compileStreaming&&"application/wasm"===tt)QQ=await WebAssembly.compileStreaming(RR);',
    'else{Me&&"application/wasm"!==tt&&v("falling back");const ee=await RR.arrayBuffer();QQ=Se?await Promise.resolve(new WebAssembly.Module(ee)):await WebAssembly.compile(ee)}',
  ].join("");
  const p2 = patches.PATCHES.find((p) => p.id === "P2");
  const p3 = patches.PATCHES.find((p) => p.id === "P3");

  test("P2 reads the response variable and assigns the result variable of the fixture", () => {
    const r = patches.applyPatch(`${loader};next()`, p2, 1);
    assert.equal(r.ok, true);
    assert.match(r.text, /^let QQ;\{const cfwBuf=await RR\.arrayBuffer\(\);/);
    assert.match(r.text, /QQ=cfwBuf\};next\(\)$/);
    // The S1 hard-coded names (`o`, `n`, `e`) must not appear.
    assert.doesNotMatch(r.text, /await o\.arrayBuffer|\bn=e\b|let n;/);
  });

  test("P3 keeps the fixture's argument name", () => {
    const r = patches.applyPatch('s=new Function("proxy",zq)(r)', p3, 1);
    assert.equal(r.text, 's=cfwNoCompile("proxy",zq)(r)');
  });

  test("P5 and P5b keep the Node specifier of the match", () => {
    const p5 = patches.PATCHES.find((p) => p.id === "P5");
    assert.equal(patches.applyPatch('x=import(/*! webpackIgnore: true */"fs")', p5, 1).text, 'x=cfwNoNode("fs")');
  });
});

