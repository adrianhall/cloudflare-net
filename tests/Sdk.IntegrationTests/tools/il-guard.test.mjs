// MT-IL-GUARD (IMP-77, CFW2017): an interpreter bundle must hold the IL of every method; an IL-stripped assembly (the output of an AOT build) in it is refused at packaging, naming the
// assembly. The two real assemblies in data/ are System.IO.Pipelines from the same runtime: the normal one and the one an AOT build leaves (method bodies zeroed in place).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FRAMEWORK, hostDir, mutatedPublish, publishDir, tool } from "./support.mjs";

const il = await tool("cfw-il.mjs");
const stageModule = await tool("cfw-stage.mjs");
const data = join(dirname(fileURLToPath(import.meta.url)), "data");
const normal = readFileSync(join(data, "System.IO.Pipelines.il.bin"));
const stripped = readFileSync(join(data, "System.IO.Pipelines.stripped.bin"));
const have = Boolean(publishDir);

describe("reading method bodies", () => {
  test("a normal assembly has no stripped body; the AOT-stripped one has most of its bodies emptied", () => {
    const a = il.inspectAssembly(normal);
    const b = il.inspectAssembly(stripped);
    assert.equal(a.methods, b.methods);
    assert.equal(a.stripped, 0);
    assert.ok(a.withBody > 0);
    assert.ok(b.stripped > 0 && b.stripped >= b.methods / 2, JSON.stringify(b));
  });

  test("extern methods without a body are not mistaken for stripped ones (CoreLib has some)", { skip: !have }, () => {
    const dir = join(publishDir, FRAMEWORK);
    const corelib = readFileSync(join(dir, "System.Private.CoreLib.dll"));
    const r = il.inspectAssembly(corelib);
    assert.equal(r.stripped, 0);
    assert.ok(r.methods > 5000);
  });
});

describe("checkIl (the CFW2017 rules)", () => {
  const summary = (/** @type {Record<string, number>} */ strippedOf) => Object.fromEntries(Object.entries(strippedOf).map(([k, v]) => [k, { methods: 100, stripped: v }]));

  test("interpreter bundle: any stripped assembly is an error naming it", () => {
    const errors = il.checkIl(summary({ "Counter.bin": 0, "System.Collections.bin": 3 }), { aot: false, stripIl: true });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].name, "System.Collections.bin");
    assert.match(errors[0].message, /IL-stripped assembly System\.Collections\.bin \(3 of 100/);
  });

  test("AOT bundle: the always-compiled assemblies and the entry assembly must be the stripped ones; others may keep IL", () => {
    const ok = il.checkIl(summary({ "System.Private.CoreLib.bin": 60, "Cloudflare.Workers.bin": 70, "Counter.bin": 75, "System.Collections.bin": 0 }), { aot: true, entry: "Counter", stripIl: true });
    assert.deepEqual(ok, []);
    const mixed = il.checkIl(summary({ "System.Private.CoreLib.bin": 60, "Cloudflare.Workers.bin": 70, "Counter.bin": 0 }), { aot: true, entry: "Counter", stripIl: true });
    assert.deepEqual(mixed.map((e) => e.name), ["Counter.bin"]);
    assert.match(mixed[0].message, /AOT bundle.*contains Counter\.bin with its IL/);
  });

  test("AOT bundle with WasmStripILAfterAOT=false keeps every IL and is not an error", () => {
    assert.deepEqual(il.checkIl(summary({ "System.Private.CoreLib.bin": 0, "Counter.bin": 0 }), { aot: true, entry: "Counter", stripIl: false }), []);
  });
});

describe("packaging refuses a stripped assembly in an interpreter bundle", { skip: !have }, () => {
  const options = (/** @type {{ publishDir: string, out: string }} */ m, extra = {}) => ({ publishDir: m.publishDir, out: m.out, runtimeVersion: "11.0.0", hostDir, ...extra });

  test("the real interpreter publish stages without CFW2017 and records no stripped assembly", () => {
    const m = mutatedPublish(() => {});
    try {
      const r = stageModule.stage(options(m));
      assert.deepEqual(r.errors, []);
      assert.deepEqual(JSON.parse(readFileSync(join(m.out, "dotnet/stage-manifest.json"), "utf8")).ilStripped, {});
    } finally {
      m.remove();
    }
  });

  test("a stripped assembly planted in the publish output is CFW2017 and names the assembly", () => {
    const m = mutatedPublish(() => {});
    try {
      const framework = join(m.publishDir, FRAMEWORK);
      const victim = readdirSync(framework).find((f) => f === "System.Collections.dll" || f === "System.Linq.dll") ?? readdirSync(framework).find((f) => /^System\.(?!Private\.CoreLib).*\.dll$/.test(f));
      assert.ok(victim, "the publish output has a System assembly to replace");
      writeFileSync(join(framework, victim), stripped);
      const r = stageModule.stage(options(m));
      assert.equal(r.errors.length, 1, JSON.stringify(r.errors));
      assert.equal(r.errors[0].code, "CFW2017");
      assert.ok(r.errors[0].file.endsWith(victim.replace(/\.dll$/, ".bin")), r.errors[0].file);
      assert.match(r.errors[0].message, new RegExp(`IL-stripped assembly ${victim.replace(/\.dll$/, ".bin").replace(/\./g, "\\.")}`));
    } finally {
      m.remove();
    }
  });

  test("the same planted assembly in a bundle declared AOT is not the interpreter error (AOT keeps non-compiled assemblies as they are)", () => {
    const m = mutatedPublish(() => {});
    try {
      const framework = join(m.publishDir, FRAMEWORK);
      writeFileSync(join(framework, "System.Linq.dll"), stripped);
      const r = stageModule.stage(options(m, { aot: true, assembly: "NoSuchEntry", stripIl: true }));
      assert.ok(r.errors.every((e) => e.code === "CFW2017" && /AOT bundle/.test(e.message)), JSON.stringify(r.errors));
    } finally {
      m.remove();
    }
  });
});
