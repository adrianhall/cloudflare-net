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
- **Logging**: exactly one structured entry per operation, success or failure, with named holes. A D1 failure logs `outcome=error` and the exception type, rethrows from the service, and the handler answers a generic 500 problem+json. Titles, notes and bodies are never logged.
- **Tests**: 32 unit tests on the test kit's `D1Fake`, and a `cf dev` integration test.

## Logging

```json
{"level":"info","msg":"create todo 1: created in 22 ms","category":"Todo.Worker.TodoService","invocation":"inv-1","handler":"CreateTodo","props":{"Operation":"create","TodoId":1,"Outcome":"created","DurationMs":22}}
{"level":"info","msg":"get todo 1: not_found in 1 ms","category":"Todo.Worker.TodoService","invocation":"inv-8","handler":"GetTodo","props":{"Operation":"get","TodoId":1,"Outcome":"not_found","DurationMs":1}}
{"level":"info","msg":"list: page (2 items) in 2 ms","category":"Todo.Worker.TodoService","invocation":"inv-16","handler":"ListTodos","props":{"Operation":"list","ItemCount":2,"Outcome":"page","DurationMs":2}}
{"level":"warn","msg":"create rejected: 2 invalid field(s): title,dueDate","category":"Todo.Worker.Handlers.TodoHandlers","invocation":"inv-9","handler":"CreateTodo","props":{"Operation":"create","ErrorCount":2,"Fields":"title,dueDate"}}
```

An unexpected D1 failure writes one `error` entry instead (level `error`, `"Outcome":"error"`, `"ExceptionType":"D1Exception"`), never the SQL values.

(Lines from `npm run dev` and `cf observability tail`; the durations are measured with the injected `TimeProvider`, whose resolution in workerd is about a millisecond.)

## Known workarounds in this sample

Each of these is code you can delete when the SDK catches up (see `docs/dx-feedback/todo.md`):

| Workaround | Where | Replace with |
| --- | --- | --- |
| The pinned local D1 id (`LOCAL_D1_ID`) in `cloudflare.config.ts`, repeated in `migrate:local` and the integration test, because the generated binding has no id and `cf d1 migrations apply` takes an id | `cloudflare.config.ts`, `package.json`, `tests/CfDev` | a local id on `[D1Database]`, or `migrations apply <name> --local` |
| The hand-rolled `Problem` record and field-error convention | `Models.cs`, `Handlers/TodoHandlers.cs` | an SDK problem+json / validation helper |
| `content-type: application/problem+json` set **after** `WriteAsJson` (which writes `application/json`) | `TodoHandlers.Problem` | `WriteAsJson(value, status, contentType)` or a problem helper |
| `List<D1Value>` and `Bind(args.ToArray())` for optional filters (no implicit conversion for nullable values) | `TodoService.ListAsync` | nullable conversions on `D1Value` |
| `.editorconfig` with `CFW0015 = none` in the unit-test project (JSON test literals look like secrets); hand-built JSON in the fixture because CFW0006 forbids reflection-based `JsonSerializer` in tests too | `tests/Todo.Tests` | analyzers scoped to Worker projects; a tighter CFW0015 |
| Hand-written query parsing and body error handling (`req.Query[...]`, `JsonException` to 400) | `TodoHandlers` | typed query/body parameters |
| `[Collection("host-bridge")]` with parallelization disabled on every test class (one fake host at a time) | `tests/Todo.Tests` | a parallel-safe `TestHost` |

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
cd samples/Todo/tests/Todo.Tests && dotnet test             # 32 unit tests, about 1 s, no workerd
cd samples/Todo/src/Todo.Worker && npm run test:cfdev       # publishes, applies migrations, runs cf dev on a random port, CRUD over HTTP, kills it by PID
```

**The integration test uses the default local state, `.cloudflare/state`** (`cf dev` does not support `--persist-to`). If you have your own local database there, the test moves it to
`.cloudflare/state.developer-backup` first and moves it back at the end; if a run is killed in between, move it back yourself (the next run refuses to start while the backup exists).

`CFW_SKIP_PUBLISH=1` skips the publish in the integration test; `CFW_SHOW_LOGS=1` prints the Worker's log output. Every process the integration test starts runs in its own process group, is killed by PID, and every wait has a hard timeout.

## Deploy

From the repository root (replace the three names; the custom domain line is optional, without it the Worker is served on workers.dev):

```bash
cd samples/Todo/src/Todo.Worker
export CFW_WORKER_NAME=todo-worker
export CFW_D1_NAME=todo-db
export CFW_WORKER_HOST=todo.example.com
npm install
export CFW_D1_ID=$(npx cf d1 create --name "$CFW_D1_NAME" | grep -Eio '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' | head -1)
test -n "$CFW_D1_ID"
npx cf d1 migrations apply "$CFW_D1_ID" --dir Migrations
npm run deploy
```

`npm run deploy` runs `predeploy` (build, bundle, bundle scan, build-stamp check) and then the stamp check again before `cf deploy`; never run `cf deploy` directly. `cloudflare.config.ts` reads `CFW_WORKER_NAME`, `CFW_WORKER_HOST`,
`CFW_D1_ID` and `CFW_D1_NAME`: **a deployed run is selected by `CFW_D1_ID` / `CFW_D1_NAME`**, not by the host variable; without them the config binds the pinned local database.

The repository's harness does the same behind Cloudflare Access: `node eng/e2e/cli/e2e.mjs todo` (D1, migrations, Access, deploy, CRUD smoke, log tail, teardown by exact name) and
`node eng/e2e/cli/e2e.mjs todo --readme`, which runs the two blocks of this README unchanged in a clean shell.

## Tear down

Delete the Worker first, the database last. In a new shell, set `CFW_WORKER_NAME` and `CFW_D1_ID` (the id `cf d1 create` printed) first; without the name `cf` would use the config's default, `todo-worker`:

```bash
cd samples/Todo/src/Todo.Worker
export CFW_WORKER_NAME=${CFW_WORKER_NAME:-todo-worker}
: "${CFW_D1_ID:?set CFW_D1_ID to the database id}"
npx cf workers delete "$CFW_WORKER_NAME" --force
npx cf d1 delete "$CFW_D1_ID" --force
```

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
