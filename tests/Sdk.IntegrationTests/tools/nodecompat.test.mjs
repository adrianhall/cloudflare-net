// MT-NODECOMPAT (US-RT-09, CFW2010): the rules of cfw-nodecompat, the heuristic scan and the authoritative check of the evaluated config.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { tempDir, toolsDir, tool } from "./support.mjs";

const nc = await tool("cfw-nodecompat.mjs");
const OFF = ["no_nodejs_compat", "no_nodejs_compat_v2"];

describe("nodeCompatState", () => {
  test("the template's flags keep it off on any date; without them it is on from 2026-08-04", () => {
    assert.equal(nc.nodeCompatState({ date: "2026-11-17", flags: OFF }).on, false);
    assert.equal(nc.nodeCompatState({ date: "2026-11-17", flags: [] }).on, true);
    assert.equal(nc.nodeCompatState({ date: "2026-08-04", flags: [] }).on, true);
    assert.equal(nc.nodeCompatState({ date: "2026-08-03", flags: [] }).on, false);
    assert.equal(nc.nodeCompatState({ date: "2026-11-17", flags: ["no_nodejs_compat"] }).on, true);
    assert.equal(nc.nodeCompatState({ date: null, flags: [] }).on, false);
  });
  test("an explicit nodejs_compat or nodejs_compat_v2 is on whatever the date and the other flags", () => {
    for (const f of ["nodejs_compat", "nodejs_compat_v2"]) {
      assert.equal(nc.nodeCompatState({ date: "2025-01-01", flags: [f] }).on, true);
      assert.equal(nc.nodeCompatState({ date: "2026-11-17", flags: [...OFF, f] }).on, true);
    }
  });
});

describe("scanConfigText (the publish-time heuristic)", () => {
  const cfg = (/** @type {string} */ date, /** @type {string | null} */ flags) => `export default defineConfig({ worker: { compatibilityDate: "${date}",${flags === null ? "" : ` compatibilityFlags: ${flags},`} entrypoint: "x" } });`;
  test("warns for a re-enabling flag, for omitted flags and for half the pair", () => {
    assert.match(nc.scanConfigText(cfg("2026-11-17", '["nodejs_compat"]')), /enables nodejs_compat/);
    assert.match(nc.scanConfigText(cfg("2026-11-17", null)), /sets no compatibilityFlags/);
    assert.match(nc.scanConfigText(cfg("2026-11-17", '["no_nodejs_compat_v2"]')), /lack no_nodejs_compat/);
  });
  test("is silent for the template's flags, an old date and a computed value; comments do not count", () => {
    assert.equal(nc.scanConfigText(cfg("2026-11-17", '["no_nodejs_compat", "no_nodejs_compat_v2"]')), null);
    assert.equal(nc.scanConfigText(cfg("2026-08-03", null)), null);
    assert.equal(nc.scanConfigText(cfg("2026-11-17", "[...flags]")), null);
    assert.equal(nc.scanConfigText(cfg("2026-11-17", '[mine, "x"]')), null);
    assert.equal(nc.scanConfigText('export default defineConfig({ worker: { compatibilityDate: DATE, entrypoint: "x" } }); // compatibilityDate: "2026-11-17"'), null);
    assert.equal(nc.scanConfigText(`// compatibilityFlags: ["nodejs_compat"]\n${cfg("2026-11-17", '["no_nodejs_compat", "no_nodejs_compat_v2"]')}`), null);
  });
});

describe("the authoritative check of the evaluated config", () => {
  /** @param {{ compatibilityDate?: string, compatibilityFlags?: string[] }} config */
  function output(config) {
    const t = tempDir("nodecompat-");
    const dir = join(t.dir, "output");
    mkdirSync(join(dir, "v1/workers/default"), { recursive: true });
    writeFileSync(join(dir, "v1/workers/default/worker.config.json"), JSON.stringify({ name: "w", ...config }));
    return { dir, remove: t.remove };
  }
  const run = (/** @type {string} */ dir) => spawnSync("node", [join(toolsDir, "cfw-nodecompat.mjs"), dir], { encoding: "utf8", timeout: 60000 });

  test("exit 0 for the template's evaluated config; exit 1 with CFW2010 naming the file when Node compat is on, even if the source was computed", () => {
    const ok = output({ compatibilityDate: "2026-11-17", compatibilityFlags: OFF });
    const bad = output({ compatibilityDate: "2026-11-17", compatibilityFlags: ["nodejs_compat", ...OFF] });
    const dflt = output({ compatibilityDate: "2026-11-17", compatibilityFlags: [] });
    try {
      assert.equal(run(ok.dir).status, 0);
      const r = run(bad.dir);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /worker\.config\.json: error CFW2010: Node compat is effectively on/);
      assert.equal(run(dflt.dir).status, 1);
    } finally {
      ok.remove();
      bad.remove();
      dflt.remove();
    }
  });

  test("an output folder with no evaluated config is an error: nothing was checked", () => {
    const t = tempDir("nodecompat-empty-");
    try {
      const r = run(join(t.dir, "nothing"));
      assert.equal(r.status, 1);
      assert.match(r.stderr, /error CFW2010: no evaluated worker config found/);
    } finally {
      t.remove();
    }
  });
});
