# Demo script: `samples/Todo` (about 15 minutes)

Presenter: Adrian, macOS, VS Code. Everything runs from the repository root unless a step says otherwise. Commands come from `samples/Todo/README.md`, `samples/Todo/src/Todo.Worker/package.json`, the `cfworker` template's `.vscode/` and `eng/e2e/scenarios/todo.mjs`. Anything not found in the repo is marked **(verify)**. Sample output lines are what the repo's docs and e2e harness show; yours will differ in ids and timings.

`samples/Todo` has **no `.vscode/` folder** (checked with a hidden-file listing). The VS Code tasks and launch config live in the template: `src/Cloudflare.Workers.Templates/templates/cfworker/.vscode/` (step 5 copies them).

Placeholders used below: `$WORKER`, `$D1_NAME`, `$HOST`, `$CLIENT_ID`, `$CLIENT_SECRET`. Never paste real values on screen.

## 0. Prerequisites and pre-flight (before the talk)

- .NET SDK **11.0.100** (`global.json` pins it) with the `wasm-tools` workload; Node.js LTS; `cf` is a project-local dev dependency (`npm install`).
- `cf` logged in on the demo account: `cf auth login` (or `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`).
- Packages in the local feed `artifacts/packages` (root `nuget.config`). The repo owner builds them with `eng/pack.mjs`; do not rebuild just before the talk.
- A custom domain you control for `$HOST` (the README's optional line), and a dedicated Access service token for the demo (see "Create the demo service token" below), exported as `$TOKEN_ID`, `$CLIENT_ID` and `$CLIENT_SECRET`.

**Create the demo service token (once, off-screen, before the talk).** Use the dedicated name `todo-demo`. **Never use, list-and-delete or otherwise touch the shared `cfnet-spikes` token.** The secret is shown **only once**, at creation, so save the output straight to a file that only you can read, outside the repo, so it never appears on screen or in git. Run this from `samples/Todo/src/Todo.Worker` after `npm install` (it uses the project-local `npx cf`, logged in with `cf auth login`):

```bash
cd samples/Todo/src/Todo.Worker
npm install
( umask 077; npx cf zero-trust access service-tokens create --name todo-demo --duration 8760h > ~/.todo-demo-token.json )
ls -l ~/.todo-demo-token.json        # expect -rw-------
```

The output is JSON with `id`, `client_id` and `client_secret`. Read the values into your shell with `node` (jq may not be installed). The parse slices from the first `{`, in case `cf` prints a non-JSON line first; nothing here echoes the secret:

```bash
tok() { node -p 'const t=require("fs").readFileSync(process.env.HOME+"/.todo-demo-token.json","utf8"); JSON.parse(t.slice(t.indexOf("{")))[process.argv[1]]' "$1"; }
export TOKEN_ID=$(tok id) CLIENT_ID=$(tok client_id) CLIENT_SECRET=$(tok client_secret)
test -n "$TOKEN_ID" && test -n "$CLIENT_ID" && test -n "$CLIENT_SECRET" && echo "token vars set"
node -e 'const t=require("fs").readFileSync(process.env.HOME+"/.todo-demo-token.json","utf8"),j=JSON.parse(t.slice(t.indexOf("{")));console.log({id:j.id,name:j.name,has_client_id:!!j.client_id,has_client_secret:!!j.client_secret})'   # no secret printed
```

Check it exists (ids and names only, no secrets): `npx cf zero-trust access service-tokens list`. Do not run `echo $CLIENT_SECRET` or `set -x`, and export these again in every new shell. `TOKEN_ID` is what the Access policy includes (step 4); `$CLIENT_ID` / `$CLIENT_SECRET` go in the `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers. Confirmed 2026-11-27: `npx cf` uses the `cf auth login` session, and the create command also works from the repo root.

**One-minute smoke (do it before going on stage):**

```bash
cd samples/Todo/src/Todo.Worker
npm install                          # warm node_modules
dotnet publish -c Release            # warm restore, builds bin/worker
cd ../../tests/Todo.Tests && dotnet test    # expect 32 passing, about 1 s
```

Then leave one terminal in `samples/Todo/src/Todo.Worker` and VS Code open on the sample folder (`code samples/Todo` from the repo root, so the workspace folder is `samples/Todo`) with `src/Todo.Worker/Env.cs`, `src/Todo.Worker/Handlers/TodoHandlers.cs`, `src/Todo.Worker/Models.cs` and `src/Todo.Worker/TodoService.cs` in tabs. Increase the terminal font size.

## 1. Tour the code (2 min)

Open each file under `src/Todo.Worker/` in the `samples/Todo` workspace:

| File | Say | Slide |
| --- | --- | --- |
| `src/Todo.Worker/Env.cs` | "One `[D1Database]` binding on a partial `Env`. The generator writes the Cloudflare config fragment `cloudflare.dotnet.ts`." | "Env and rows" |
| `src/Todo.Worker/Handlers/TodoHandlers.cs` | "`[CloudflareWorker]` plus `[HttpRoute]`, constructor injection, `ILogger<T>`: Azure Functions shape, Cloudflare names." | "Handlers" |
| `src/Todo.Worker/Models.cs` | "`[D1Row]` record: source-generated mapper, no reflection, no EF Core." | "Env and rows" |

Optional: `src/Todo.Worker/cloudflare.config.ts` ("hand-written; reads `CFW_*` variables; local run pins a local D1 id").

## 2. Run locally with `cf dev` (4 min)

```bash
cd samples/Todo/src/Todo.Worker
npm run migrate:local        # cf d1 migrations apply <LOCAL_D1_ID> --local --dir Migrations
dotnet publish -c Release    # builds bin/worker
npm run dev                  # cf dev
```

Say: "`cf dev` runs the real workerd runtime locally, with a local D1." Audience sees the migration apply `0001_init.sql`, then `Ready on http://localhost:8787` (port **8787** per the README; if `cf dev` prints another, use that one **(verify)**).

In a second terminal:

```bash
curl -i -X POST localhost:8787/todos -H 'content-type: application/json' -d '{"title":"Buy milk"}'
curl 'localhost:8787/todos?completed=false&limit=10'
curl localhost:8787/todos/1
curl -i -X PUT localhost:8787/todos/1 -H 'content-type: application/json' -d '{"title":"Buy oat milk"}'
curl -i -X PATCH localhost:8787/todos/1/complete
curl -i -X DELETE localhost:8787/todos/1
curl -i -X POST localhost:8787/todos -H 'content-type: application/json' -d '{"title":""}'
```

Audience sees `HTTP/1.1 201 Created` with `location: /todos/1`, then a JSON page, `204 No Content` for the delete, and a `400` `application/problem+json` for the empty title. In the `cf dev` terminal, **one structured log line per operation**:

```json
{"level":"info","msg":"create todo 1: created in 22 ms","category":"Todo.Worker.TodoService","invocation":"inv-1","handler":"CreateTodo","props":{"Operation":"create","TodoId":1,"Outcome":"created","DurationMs":22}}
```

Say: "Named holes, not string soup. Titles and bodies are never logged." Stop the dev server with Ctrl+C.

## 3. Breakpoints and debugging (3 min)

**Be precise:** the POC supports breakpoint debugging in the **desktop unit tests** (CoreCLR), not inside `cf dev`/workerd. The tests run the same handlers and `TodoService` against the test kit's D1 fake (`D1Fake`).

Setup (once; the sample lacks `.vscode`):

```bash
mkdir -p samples/Todo/.vscode
cp src/Cloudflare.Workers.Templates/templates/cfworker/.vscode/{tasks,launch}.json samples/Todo/.vscode/
```

The template files use the names `CfApp.Tests`, `tests/CfApp.Tests` and `CfApp.slnx`. Edit them for the sample: process name and project `Todo.Tests`, project path `tests/Todo.Tests` (relative to the `samples/Todo` workspace folder). Easier: generate a fresh project with `dotnet new cfworker -n Demo` and open that folder, where the files are already correct (this is what the audience will do).

Script:

1. Open `src/Todo.Worker/TodoService.cs` (or `Handlers/TodoHandlers.cs`) and set a breakpoint in `CreateAsync`.
2. Run Run → Start Debugging, or the green play button on "Attach to Todo.Tests". (macOS dictation may grab **F5**; use the menu or button.) Its `preLaunchTask` is `test (debug)`: `dotnet run --project tests/Todo.Tests -- -waitForDebugger`, a background task that prints "Waiting for debugger to be attached".
3. The debugger attaches by `processName`; the breakpoint is hit in the `Create_returns_201…` test. Show the Variables pane (`input`, the D1 statement), then Continue.

Say: "Inside workerd you debug through the structured logs; stepping through .NET inside workerd isn't supported yet, it's a deferred investigation." If attach fails, show Test Explorer instead and move on.

## 4. Deploy and show it live (4 min)

Order matters: D1, remote migration, **Access application and policy, then deploy**. Without Access the account's default deny-all applies and requests fail with **error 1050**.

```bash
cd samples/Todo/src/Todo.Worker
export CFW_WORKER_NAME=$WORKER CFW_D1_NAME=$D1_NAME CFW_WORKER_HOST=$HOST
npm install
export CFW_D1_ID=$(npx cf d1 create --name "$CFW_D1_NAME" | grep -Eio '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' | head -1)
test -n "$CFW_D1_ID"
npx cf d1 migrations apply "$CFW_D1_ID" --dir Migrations     # remote by default
```

Access: the repo's harness creates the application (domain `$HOST`) and one `non_identity` policy that includes `service_token: { token_id }` (`eng/e2e/lib/access.mjs:22`); for the demo, `token_id` is your `$TOKEN_ID` from section 0 with `cf-access-policy apply -c <config> --env-file <file> --yes` from `eng/e2e/node_modules/.bin/` (`eng/e2e/lib/access.mjs` writes the config). For a live demo, create the same thing in the Zero Trust dashboard (self-hosted application on `$HOST`, policy including your service token), or use your own prepared `cf-access-policy` config **(verify)**. Do this off-stage if you can.

Deploy (never run `cf deploy` directly; `predeploy` does the bundle scan and stamp check):

```bash
npm run deploy
```

Audience sees `stamp ok: <16 hex>` twice, `cfw-scan: … 0 finding(s)`, `Worker Startup Time: N ms`, then the deployed version id.

Request through Access (browser: open `https://$HOST/todos`, log in via Access; or curl with a service token from your environment):

```bash
curl -i "https://$HOST/todos"                     # no token: 302 or 403 from Access
curl -i "https://$HOST/todos" -H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $CLIENT_SECRET"
curl -i -X POST "https://$HOST/todos" -H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $CLIENT_SECRET" \
  -H 'content-type: application/json' -d '{"title":"Hello from the edge"}'
```

Log for that request (second terminal, start it first, then send the POST; events can lag 10–40 s):

```bash
npx cf observability tail --worker "$CFW_WORKER_NAME"
```

Audience sees a line like `create todo 2: created in 31 ms` with `Operation`, `TodoId`, `Outcome`, `DurationMs`.

**Fallback if the network or Access fails live:** show the rehearsed run, or run the harness (creates and removes its own `cfw-e2e-` resources): `node eng/e2e/cli/e2e.mjs todo`.

## 5. Tear down (1 min)

Delete the Worker first, the database last, by exact name. Only delete what you created in this demo:

```bash
export CFW_WORKER_NAME=${CFW_WORKER_NAME:-todo-worker}
: "${CFW_D1_ID:?set CFW_D1_ID to the database id}"
npx cf workers delete "$CFW_WORKER_NAME" --force
npx cf d1 delete "$CFW_D1_ID" --force
```

Then remove the Access application and policy you created (dashboard, or `cf-access-policy remove` with the same config as for `apply` **(verify)**). Finally delete **only the demo token** and its local file:

```bash
cd samples/Todo/src/Todo.Worker
npx cf zero-trust access service-tokens delete "$TOKEN_ID" --force
rm ~/.todo-demo-token.json
unset TOKEN_ID CLIENT_ID CLIENT_SECRET
```

Leave the shared `cfnet-spikes` token, and anything you did not create, alone.

## If something goes wrong

| Symptom | Likely cause and fix |
| --- | --- |
| Error **1050** on the deployed URL | No Access application/policy for the host. Create them (before deploying), wait a minute. |
| `522` or `1104` for the first minute after deploy; curl exit 6 / HTTP 0 | A brand-new custom domain is still propagating or negatively cached. Wait, retry (the harness waits up to about 2 min). |
| `503` with `X-CFW-Reason: lock-timeout`, `runtime-suspect` or `lock-reentry` | The per-isolate .NET call lock gave up (`Retry-After: 1`). Retry; show `X-CFW-Reason` as the diagnosis. |
| `error code: 1102` | Isolate exceeded its memory limit and was recycled; retry. If every request fails after a rebuild, delete `bin/Release/net11.0/publish` and `obj/Release/net11.0/{wasm,linked}` and republish (a stale AOT build can break a JIT bundle). |
| `cf dev` "port in use" | Another `cf dev` is running: stop it by its PID (`lsof -i :8787`), or use the port `cf dev` prints. The flag to choose a port is **(verify)**. |
| First request is slower than the rest | Expected: the .NET runtime starts on the first request (cold start, Paid plan baseline); send one warm-up request before the audience watches. |
| `DELETE`/`PUT` gives a one-off 403 or 500 right after a deploy | Seen once in e2e runs, probably edge propagation of a new custom domain; retry. |
| Attach does not hit the breakpoint | The `test (debug)` task must show "Waiting for debugger"; the `processName` must match the test project (`Todo.Tests`). Use Test Explorer as the fallback. |
