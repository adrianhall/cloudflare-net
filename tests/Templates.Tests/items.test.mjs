// TT-ITEMS (spec §14.8): each item template added to a fresh project still builds and tests green; a cfbinding with a duplicate env name raises CFW0009.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { MIN, build, copyProject, installTemplates, newProject, tempDir, test as dotnetTest } from "./lib/templates.mjs";

/** @type {Awaited<ReturnType<typeof installTemplates>>} */
let templates;
/** @type {Awaited<ReturnType<typeof newProject>>} */
let base;
const work = tempDir("tt-items");
before(async () => {
  templates = await installTemplates();
  base = await newProject(templates, work.dir, "Shop");
}, { timeout: 12 * MIN });
after(() => {
  templates?.cleanup();
  work.cleanup();
});

let counter = 0;
/**
 * A fresh copy of the generated project, the `dotnet new` commands run in its Worker folder, then a warnings-as-errors build and the tests.
 * @param {string[][]} commands the `dotnet new` arguments, each run in the Worker folder
 * @param {(worker: string) => void} [check] extra assertions on the files
 */
async function addAndVerify(commands, check) {
  const root = join(work.dir, `copy-${++counter}`);
  copyProject(base.root, root);
  const worker = join(root, "src", "Shop.Worker");
  for (const args of commands) {
    const r = await templates.dotnetNew(args, worker);
    assert.ok(r.ok, `dotnet new ${args.join(" ")}:\n${r.tail}`);
  }
  check?.(worker);
  const b = await build(root);
  assert.ok(b.ok, b.tail);
  assert.match(b.output, /0 Warning\(s\)/);
  const t = await dotnetTest(root);
  assert.ok(t.ok, t.tail);
  return { root, worker };
}
const read = (/** @type {string} */ worker, /** @type {string} */ file) => readFileSync(join(worker, file), "utf8");

describe("TT-ITEMS: item templates", () => {
  test("cfworker-handler --trigger http with a route parameter: the parameter is added to the method", { timeout: 15 * MIN }, async () => {
    await addAndVerify([["cfworker-handler", "-n", "GetOrder", "--trigger", "http", "--route", "orders/{id}/items/{item}", "-o", "Handlers", "--namespace", "Shop.Worker.Handlers"]], (worker) => {
      const code = read(worker, "Handlers/GetOrder.cs");
      assert.match(code, /namespace Shop\.Worker\.Handlers;/);
      assert.match(code, /\[HttpRoute\("GET", "orders\/\{id\}\/items\/\{item\}"\)\] WorkerRequest req, string id, string item\)/);
    });
  });

  test("cfworker-handler --trigger http without parameters, with a method", { timeout: 15 * MIN }, async () => {
    await addAndVerify([["cfworker-handler", "-n", "Ping", "--route", "ping", "--method", "POST", "-o", "Handlers", "--namespace", "Shop.Worker.Handlers"]], (worker) => {
      assert.match(read(worker, "Handlers/Ping.cs"), /\[HttpRoute\("POST", "ping"\)\] WorkerRequest req\)/);
    });
  });

  test("cfworker-handler --trigger cron and --trigger queue", { timeout: 15 * MIN }, async () => {
    await addAndVerify([
      ["cfworker-handler", "-n", "Nightly", "--trigger", "cron", "--schedule", "0 2 * * *", "-o", "Handlers", "--namespace", "Shop.Worker.Handlers"],
      ["cfworker-handler", "-n", "Mails", "--trigger", "queue", "--queue", "mails", "-o", "Handlers", "--namespace", "Shop.Worker.Handlers"],
    ], (worker) => {
      assert.match(read(worker, "Handlers/Nightly.cs"), /\[CronTrigger\("0 2 \* \* \*"\)\]/);
      assert.match(read(worker, "Handlers/Mails.cs"), /\[QueueConsumer\("mails"\)\] QueueMessage<MailsMessage> message/);
    });
  });

  test("cfdurableobject adds the class and the Env binding (default: the plural of the name); --binding-name and --no-binding", { timeout: 15 * MIN }, async () => {
    const { worker } = await addAndVerify([
      ["cfdurableobject", "-n", "Counter", "-o", "DurableObjects", "--namespace", "Shop.Worker.DurableObjects"],
      ["cfdurableobject", "-n", "Room", "--binding-name", "Lobbies", "-o", "DurableObjects", "--namespace", "Shop.Worker.DurableObjects"],
      ["cfdurableobject", "-n", "Plain", "--no-binding", "-o", "DurableObjects", "--namespace", "Shop.Worker.DurableObjects"],
    ], (w) => {
      assert.match(read(w, "DurableObjects/Env.Counters.cs"), /namespace Shop\.Worker;[\s\S]*DurableObjectNamespace<Counter> Counters/);
      assert.match(read(w, "DurableObjects/Env.Lobbies.cs"), /DurableObjectNamespace<Room> Lobbies/);
      assert.equal(existsSync(join(w, "DurableObjects/Env.Plains.cs")), false);
    });
    assert.match(read(worker, "cloudflare.dotnet.ts"), /COUNTERS: bindings\.durableObject/);
    assert.match(read(worker, "cloudflare.dotnet.ts"), /LOBBIES: bindings\.durableObject/);
  });

  test("cfworkflow adds the workflow, its records and the binding; --input-record and --output-record name the records", { timeout: 15 * MIN }, async () => {
    const { worker } = await addAndVerify([["cfworkflow", "-n", "OrderFlow", "--input-record", "OrderInput", "--output-record", "OrderResult", "-o", "Workflows", "--namespace", "Shop.Worker.Workflows"]], (w) => {
      const code = read(w, "Workflows/OrderFlow.cs");
      assert.match(code, /record OrderInput\(/);
      assert.match(code, /record OrderResult\(/);
      assert.match(code, /class OrderFlow : Workflow<OrderInput, OrderResult>/);
      assert.match(read(w, "Workflows/Env.OrderFlows.cs"), /WorkflowBinding<OrderFlow, OrderInput, OrderResult> OrderFlows/);
    });
    assert.match(read(worker, "cloudflare.dotnet.ts"), /ORDER_FLOWS|ORDERFLOWS/);
  });

  test("cfmigration numbers the file with --seq (padded to four digits)", { timeout: 15 * MIN }, async () => {
    await addAndVerify([["cfmigration", "-n", "create_orders", "--seq", "2", "-o", "Migrations"], ["cfmigration", "-n", "add_index", "--seq", "13", "-o", "Migrations"]], (worker) => {
      assert.ok(existsSync(join(worker, "Migrations/0002_create_orders.sql")));
      assert.ok(existsSync(join(worker, "Migrations/0013_add_index.sql")));
    });
  });

  test("cfbinding for d1, kv, r2, queue, var and secret declares one attributed property each; --env-name sets Name", { timeout: 15 * MIN }, async () => {
    const { worker } = await addAndVerify([
      ["cfbinding", "--kind", "d1", "--name", "Db", "--resource", "app-db", "-o", ".", "--namespace", "Shop.Worker"],
      ["cfbinding", "--kind", "kv", "--name", "Cache", "--resource", "cache", "-o", ".", "--namespace", "Shop.Worker"],
      ["cfbinding", "--kind", "r2", "--name", "Uploads", "--resource", "uploads", "-o", ".", "--namespace", "Shop.Worker"],
      ["cfbinding", "--kind", "queue", "--name", "Jobs", "--resource", "jobs", "-o", ".", "--namespace", "Shop.Worker"],
      ["cfbinding", "--kind", "var", "--name", "Currency", "--resource", "EUR", "-o", ".", "--namespace", "Shop.Worker"],
      ["cfbinding", "--kind", "secret", "--name", "ApiToken", "-o", ".", "--namespace", "Shop.Worker"],
      ["cfbinding", "--kind", "kv", "--name", "Sessions", "--resource", "sessions", "--env-name", "SESS", "-o", ".", "--namespace", "Shop.Worker"],
      ["cfbinding", "--kind", "service", "--name", "Auth", "--resource", "auth-worker", "-o", ".", "--namespace", "Shop.Worker"],
    ], (w) => {
      assert.match(read(w, "Env.Db.cs"), /\[D1Database\("app-db"\)\]\s+public partial D1Database Db/);
      assert.match(read(w, "Env.Cache.cs"), /\[KvNamespace\("cache"\)\]/);
      assert.match(read(w, "Env.Uploads.cs"), /\[R2Bucket\("uploads"\)\]/);
      assert.match(read(w, "Env.Jobs.cs"), /\[QueueProducer\("jobs"\)\]\s+public partial QueueProducer<JobsMessage> Jobs/);
      assert.match(read(w, "Env.Currency.cs"), /\[Var\(Default = "EUR"\)\]/);
      assert.match(read(w, "Env.ApiToken.cs"), /\[Secret\(\)\]\s+public partial Secret ApiToken/);
      assert.match(read(w, "Env.Sessions.cs"), /\[KvNamespace\("sessions", Name = "SESS"\)\]/);
    });
    const generated = read(worker, "cloudflare.dotnet.ts");
    for (const key of ["DB:", "CACHE:", "UPLOADS:", "JOBS:", "CURRENCY:", "API_TOKEN:", "SESS:", "AUTH:"]) assert.ok(generated.includes(key), `${key} in cloudflare.dotnet.ts`);
  });

  test("cfbinding with a duplicate env name fails the build with CFW0009", { timeout: 15 * MIN }, async () => {
    const root = join(work.dir, `copy-${++counter}`);
    copyProject(base.root, root);
    const worker = join(root, "src", "Shop.Worker");
    for (const args of [["cfbinding", "--kind", "d1", "--name", "Db", "--resource", "app-db", "-o", ".", "--namespace", "Shop.Worker"], ["cfbinding", "--kind", "kv", "--name", "Cache", "--resource", "cache", "--env-name", "DB", "-o", ".", "--namespace", "Shop.Worker"]]) {
      assert.ok((await templates.dotnetNew(args, worker)).ok);
    }
    const b = await build(root);
    assert.equal(b.ok, false, "the build must fail");
    assert.match(b.output, /error CFW0009/);
  });

  test("cfbinding --kind service declares a real service binding (fetch) and the fragment binds the Worker", { timeout: 15 * MIN }, async () => {
    const { worker } = await addAndVerify([["cfbinding", "--kind", "service", "--name", "Billing", "--resource", "billing-worker", "-o", ".", "--namespace", "Shop.Worker"]], (w) => {
      assert.match(read(w, "Env.Billing.cs"), /\[ServiceBinding\("billing-worker"\)\]\s+public partial ServiceBinding Billing/);
    });
    assert.match(read(worker, "cloudflare.dotnet.ts"), /BILLING: bindings\.worker\(\{ worker: "billing-worker" \}\)/);
  });

  test("cfenv writes an Env.cs skeleton that replaces the project's Env", { timeout: 15 * MIN }, async () => {
    await addAndVerify([["cfenv", "--namespace", "Shop.Worker", "-o", ".", "--force"]], (worker) => {
      assert.match(read(worker, "Env.cs"), /\[WorkerEnv\][\s\S]*\[Var\(Default = "Hello"\)\]/);
    });
  });
});
