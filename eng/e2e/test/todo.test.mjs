// Unit tests of the Todo scenario's pure parts: the names it owns and the README blocks it runs (no credentials needed).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { OWNED_NAME } from "../lib/run.mjs";
import { readmeBlock, todoNames } from "../scenarios/todo.mjs";

const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../samples/Todo/README.md"), "utf8");

describe("todo scenario", () => {
  test("a run owns exactly a Worker, its Access app and policy, and a D1 database, all matching the owned pattern", () => {
    const n = todoNames("a1b2c3d4");
    assert.equal(n.worker, "cfw-e2e-a1b2c3d4-todo");
    assert.equal(n.accessApp, n.worker);
    assert.deepEqual(n.accessPolicies, ["cfw-e2e-a1b2c3d4-todo-service"]);
    assert.equal(n.d1, "cfw-e2e-a1b2c3d4-db");
    for (const name of [n.worker, n.accessApp, n.accessPolicies[0], n.d1]) assert.ok(OWNED_NAME.test(name), name);
  });

  test("the README's deploy block sets the placeholders the harness replaces and ends in npm run deploy", () => {
    const deploy = readmeBlock(readme, "## Deploy");
    for (const placeholder of ["todo-worker", "todo-db", "todo.example.com"]) assert.ok(deploy.includes(placeholder), placeholder);
    assert.match(deploy, /npx cf d1 migrations apply "\$CFW_D1_ID"/);
    assert.match(deploy.trim(), /npm run deploy$/);
  });

  test("the README's tear down block deletes the Worker before the database", () => {
    const down = readmeBlock(readme, "## Tear down");
    assert.ok(down.indexOf("workers delete") >= 0 && down.indexOf("workers delete") < down.indexOf("d1 delete"));
  });
});
