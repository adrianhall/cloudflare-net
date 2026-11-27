# Todo: the model sample

A small HTTP API on **D1**, written the way a .NET developer expects: attributes for routes, constructor injection, a typed `Env`, `[D1Row]` records, `ILogger<T>`, and unit tests that run on CoreCLR.
Copy this folder when you start a new Worker.

| Route | Behaviour |
| --- | --- |
| `GET /todos?completed=&limit=&cursor=` | Page of todos, newest first (`limit` 1-100, default 20). `nextCursor` is absent on the last page. |
| `GET /todos/{id}` | The todo, or 404 `application/problem+json` |
| `POST /todos` | 201 + `Location`, or 400 problem+json with an `errors` object (field name to messages) |
| `PUT /todos/{id}` | Replaces title, notes, completed, dueDate; 404 / 400 as above |
| `PATCH /todos/{id}/complete` | Marks the todo complete (idempotent) |
| `DELETE /todos/{id}` | 204, or 404 |

A todo: `id` (integer), `title` (required, 1-200 characters), `notes?`, `completed`, `dueDate?` (`yyyy-MM-dd`), `createdAt`, `updatedAt` (UTC, written by the Worker).

**Why an integer id?** It is D1's `INTEGER PRIMARY KEY`: no extra column or index, and the id doubles as the paging cursor (`WHERE id < ?cursor ORDER BY id DESC`).
It tells outsiders how many todos exist and is guessable, which is fine for a todo list behind a login; use a GUID (`D1Value` converts `Guid` to text) when ids must not leak.
Ids stay far below 2^53, the largest integer that crosses the JavaScript boundary exactly.

## What it shows

- **Handlers** (`Handlers/TodoHandlers.cs`): `[CloudflareWorker]` + `[HttpRoute("GET", "todos/{id:long}")]`; `WorkerRequest.Query`, `ReadFromJsonAsync`, `WriteAsJson`. The route constraint `:long` makes `/todos/abc` a 404.
- **Services and DI** (`TodoService.cs`, `Program.cs`): `AddScoped<TodoService>()`; handlers and services take `Env`, `TimeProvider` and `ILogger<T>` in the constructor.
- **D1** (`Env.cs`, `Models.cs`, `Migrations/0001_init.sql`): `[D1Database]` binding, `Prepare(...).Bind(...).AllAsync<TodoItem>()`, `[D1Row]` mapping (`DueDate` is column `due_date`), `INSERT/UPDATE ... RETURNING`.
  The index `todos_completed_id (completed, id)` serves the filtered list.
- **Validation** (`TodoValidator.cs`): plain code returning a field-to-messages dictionary; the handler turns it into problem+json (`Problem` in `Models.cs`).
- **Logging**: one structured entry per operation, with named holes. Titles, notes and bodies are never logged.
- **Tests**: 26 unit tests on the test kit's `D1Fake`, and a `cf dev` integration test.

## Logging

```json
{"level":"info","msg":"create todo 1: created in 22 ms","category":"Todo.Worker.TodoService","invocation":"inv-1","handler":"CreateTodo","props":{"Operation":"create","TodoId":1,"Outcome":"created","DurationMs":22}}
{"level":"info","msg":"get todo 1: not_found in 1 ms","category":"Todo.Worker.TodoService","invocation":"inv-8","handler":"GetTodo","props":{"Operation":"get","TodoId":1,"Outcome":"not_found","DurationMs":1}}
{"level":"info","msg":"list: page (2 items) in 2 ms","category":"Todo.Worker.TodoService","invocation":"inv-16","handler":"ListTodos","props":{"Operation":"list","ItemCount":2,"Outcome":"page","DurationMs":2}}
{"level":"warn","msg":"create rejected: 2 invalid field(s): title,dueDate","category":"Todo.Worker.Handlers.TodoHandlers","invocation":"inv-9","handler":"CreateTodo","props":{"Operation":"create","ErrorCount":2,"Fields":"title,dueDate"}}
```

(Lines from `npm run dev` and `cf observability tail`; the durations are measured with the injected `TimeProvider`, whose resolution in workerd is about a millisecond.)

## Prerequisites

.NET SDK 11.0.100 with the `wasm-tools` workload, Node.js LTS. In this repository the packages come from `artifacts/packages` (see the repo `nuget.config`); the other samples need the same.
To deploy: `cf auth login` (or `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`).

## Run locally

```bash
cd samples/Todo/src/Todo.Worker
npm install
npm run migrate:local        # creates the local D1 and applies Migrations/*.sql
dotnet publish -c Release    # builds bin/worker
npm run dev                  # cf dev on http://localhost:8787
curl -i -X POST localhost:8787/todos -H 'content-type: application/json' -d '{"title":"Buy milk"}'
curl 'localhost:8787/todos?completed=false&limit=10'
```

`cf d1 migrations apply` takes a database **id** even for the local simulation, so `cloudflare.config.ts` pins one (`LOCAL_D1_ID`) and `migrate:local` uses the same value.

## Test

```bash
cd samples/Todo/tests/Todo.Tests && dotnet test             # 26 unit tests, about 1 s, no workerd
cd samples/Todo/src/Todo.Worker && npm run test:cfdev       # publishes, applies migrations, runs cf dev on a random port, CRUD over HTTP, kills it by PID
```

`CFW_SKIP_PUBLISH=1` skips the publish in the integration test; `CFW_SHOW_LOGS=1` prints the Worker's log output. Every process the integration test starts runs in its own process group, is killed by PID, and every wait has a hard timeout.

## Deploy and tear down

```bash
cd samples/Todo/src/Todo.Worker
cf d1 create --name todo-db              # note the id
cf d1 migrations apply <id> --dir Migrations
CFW_D1_ID=<id> npm run deploy            # predeploy: build, bundle, bundle scan, build-stamp check; then cf deploy
cf workers delete todo-worker --force
cf d1 delete <id>                        # delete the database last (D1 takes the id, not the name)
```

`CFW_WORKER_NAME`, `CFW_WORKER_HOST` (custom domain) and `CFW_D1_NAME` / `CFW_D1_ID` are read by `cloudflare.config.ts`. Never run `cf deploy` directly: it skips the guards.
The repository's deploy harness does all of this behind Cloudflare Access: `node eng/e2e/cli/e2e.mjs todo` (D1, migrations, Access, deploy, CRUD smoke, log tail, teardown by exact name).

## Layout

```
src/Todo.Worker/
  Program.cs                 DI and logging setup
  Env.cs                     the D1 binding
  Models.cs                  TodoItem [D1Row], TodoInput, TodoPage, Problem, AppJson (JSON metadata)
  TodoValidator.cs           validation, no I/O
  TodoService.cs             D1 operations + one log entry each
  Handlers/TodoHandlers.cs   routes
  Migrations/0001_init.sql
  cloudflare.config.ts       hand-written; cloudflare.dotnet.ts is generated by the build
tests/Todo.Tests/            unit tests (xunit v3, Cloudflare.Workers.Testing)
tests/CfDev/                 cf dev integration test (node:test)
```

## Copying this sample

1. Copy `samples/Todo`, rename the project and namespace, change `[D1Database("todo-db")]`, the worker name and `LOCAL_D1_ID` (any new GUID).
2. Inside this repository the root `nuget.config` and `global.json` apply; outside it you need a `nuget.config` for the Cloudflare.Workers packages and `global.json` with `msbuild-sdks` (what `dotnet new cfworker` generates).
3. The test project here references the packaged `Cloudflare.Workers.Testing`, like a user would.
4. JSON: every type that crosses a boundary must be in `AppJson` (source generation only); don't call `JsonSerializer` without type info (CFW0006), also not in tests.
