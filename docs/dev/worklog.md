# Worklog

## 2026-11-26 — P1 (local part), start

- Scaffold: `global.json`, `Directory.Build.props`, `Directory.Packages.props`, `nuget.config` (local feed + repo-local package cache), `eng/pack.mjs`.
- Runtime core, generator, SDK props/targets ported from S3, Node tools `cfw-stage`, `cfw-config`, `verify-stamp`/`cfw-stamp`, host files.
- **First proof (DEC-71):** `node eng/pack.mjs`, `dotnet publish -c Release` of `samples/HelloWorker`, `cfw-stage` (all 17 patch/assertion counts matched on 11.0.0 first time), `cf dev -- --port 8799`: `/hello/Ada` → 200 `Hello, Ada!`, `/delay/20` → 200, `/nope` → 404 problem+json. Library `[JSExport]` survives trimming and `runMain()` + `[ModuleInitializer]` registration works. No leftover processes.

## 2026-11-26 — P1 (local part), done

- Packaging targets `CloudflareGenerateConfig`, `CloudflarePackageWorker`, `CloudflareSizeGate` wired to the Node tools (`cfw-stage`, `cfw-config`, `cfw-stamp`/`verify-stamp`, `cfw-scan`, `cfw-report`); CFW2001/2003/2004/2006/2007/2008/2009/2011/3001–3003 each covered by a test.
- Runtime library (`Entry`, frames, request/response/context/headers/query, `Fetch`, `WorkerApplication`), generator (router with §7.2 constraints, 404/405 + `Allow`, sync/async decision, `[ModuleInitializer]`, manifest, CFW0001/CFW0012/CFW0090), sample `samples/HelloWorker`.
- Tests: `Cloudflare.Workers.Tests` 75, `Cloudflare.Workers.Generators.Tests` 38, `Sdk.IntegrationTests` 25 (incl. 48 `node:test` cases run by `ToolTests`), workerd harness 14 (WT-ASYNC-PAR: K = 2/4/8/16 × timer and fetch × 50 bursts).
- Verified: `node eng/ci.mjs` GREEN in 2.6 min on a warm machine (CI-0..CI-3). Publishing the fresh fixture twice gives identical bytes (DeterminismTests). Hello upload 2,779 KiB (2.71 MiB) uncompressed, 1,049 KiB gzip against the 6.0 MiB budget; host JS (host, entries, imports, worker.mjs) 26.4 KiB.
- No deploys, no Access changes. No `cf dev`/`workerd`/`node` left running (checked with `ps`).
- Not done in this chunk: negative controls that need a modified host (no-pump hang, no-lock failure), deployed PT-COLD/Access, Wrangler-bundle scan after `cf build` (template step, P5), `tsc --noEmit` of the host (TypeScript not installed).

## 2026-11-26 — P1 deploy leg (eng/e2e), run `0gytp680`

- Ported `spikes/shared` to `eng/e2e/` (run-based: run manifest, Access-first deploy with `cf-access-policy`, read-only use of the shared `cfnet-spikes` token, teardown + `verifyGone` by exact name from paginated listings, orphan reaper dry-run). Unit tests: 11 (`npm test --prefix eng/e2e`).
- Sample changes it needed: `cloudflare.config.ts` reads `CFW_WORKER_NAME`/`CFW_WORKER_HOST` (custom domain, `workersDev: false`, invocation logs at sampling 1), `/hello` and `/delay` answer `x-isolate` and `x-isolate-request` headers. Scan allow list for 11.0.0 gained the four reviewed sites of the Wrangler bundle (`bundle/worker.js`: 5 + 2 + 1 + 1), pinned by count.
- **First attempt** (run `0gytfa7z`): the smoke check failed because the pinned-address `lookup` ignored Node's `all: true` form; I stopped the leg by PID and tore the run down with `e2e teardown 0gytfa7z` (this also exercised the CLI teardown path); verified gone by name. Fixed in `lib/http.mjs`.
- **Run `0gytp680`** (`node eng/e2e/cli/e2e.mjs hello`, exit 0, results in `eng/e2e/results/p1-hello-0gytp680.json`):
  - Wrangler-bundle scan (`cf build`, then `cfw-scan .cloudflare/output`): 0 unreviewed findings, 9 accepted. `npm run predeploy`: stamp ok.
  - Deploy: `Worker Startup Time` 23 ms (`cf workers versions get latest` agrees); gate warn 60 / fail 120: pass. Upload 2,828.79 KiB (gzip 1,041.73 KiB) as reported by `cf deploy`.
  - Smoke: unauthenticated HTTP 403 from our Access app; with the token `/hello/Ada` 200 (272 ms), `/delay/50` 200, fetch route 200 (`upstream 200: fl=… h=cloudflare.com`).
  - **PT-COLD hello**, 10 valid cold first requests (fresh version each, `x-isolate-request: 1`, 0 excluded, colo AMS only), platform numbers from Workers Logs: CPU p50 106.5 / p95 194.2 / max 223 ms (budget 520); wall p50 108 / p95 195.2 / max 224 ms (budget 600); external p50 271.5 / p95 352 ms; warm CPU p50 3 ms. **One vantage (this Mac, AMS); the spec's ≥ 2 regions was not possible**, so the IAD-binding region is not covered. The earlier S2 hello numbers were AMS 53/76 and IAD 221/344: this host build is ≈ 2× S2's AMS CPU (the bundle is larger and includes the host/lock code); still inside the budget.
  - **Deployed WT-ASYNC-PAR smoke**: K = 8 and 16, 50 simultaneous bursts of `/delay/50` each: 1,200 requests, 0 failures, 0 start-order violations. **Honest limit:** 0 of 100 bursts were fully co-located (the platform spread each burst over 5-6 isolates of 7), so the deployed run mostly exercised stateless fan-out, not the per-isolate lock; lock behaviour under overlap is covered locally.
  - Teardown (in the `finally`) and verification:
    ```
    cf workers delete cfw-e2e-0gytp680-hello: exit 0
    cf-access-policy remove: ok
    verify: worker cfw-e2e-0gytp680-hello: gone (workers 0 listed over 1 page(s))
    verify: access app cfw-e2e-0gytp680-hello: gone (apps 0 listed over 1 page(s))
    verify: access policies cfw-e2e-0gytp680-hello-service: gone (policies 0 listed over 1 page(s))
    verify: custom domain cfw-e2e-0gytp680-hello.cfapps.uk: gone (domains 0 listed over 1 page(s))
    ```
    Only the shared service token `cfnet-spikes` remains (kept by design).

## 2026-11-26 — P1 review fixes

Eight review findings fixed (decisions IMP-20, IMP-21): fake-handle `clearTimeout` (new `host-scheduler.mjs`, 9 unit tests), untested-runtime scan baseline (8 end-to-end stage+scan tests, 2 publish tests with `CloudflareRuntimeVersionLabel`), process-group registry and pack cleanup (3 tests), simultaneous WT-ASYNC-PAR with lock-summary assertions and a lock-off negative control (guarded test hooks), capture test with renamed identifiers, `startError` cleared on retry (not unit-tested: `host.mjs` imports the loader), `/delay` clamp, `CFW2013`. `node eng/ci.mjs` green in 2.9 min: 14 eng/e2e, 75 runtime, 38 generator, 27 SDK (incl. the node tool tests), 16 workerd.

## 2026-11-26 — P2 chunk a (env, D1, JSON, DI, logging, test kit, Orders)

- **Built:** `[WorkerEnv]` + `[D1Database]`/`[Var]`/`[Secret]` (redacted `Secret`, `MissingSecretException`), D1 end to end (small JSON frame, typed columns for results over 32 rows or 8 KB, batch, exec, int64 guard, `D1Exception` statement index), `[D1Row]` mappers, JSON extensions over user contexts, DI (`ServiceFactory`), own logging, `Cloudflare.Workers.Testing` (`TestHost`, `TestEnv`, `FakeFetch`, `D1Fake`), `samples/Orders` (GET/POST `/orders`, `/orders/{id}`, `/orders/count`, `/orders/bulk`, `/diagnostics/int64`; migration `0001_init.sql`), `eng/ledger.json` + `ledger-check`.
- **Verified:** `node eng/ci.mjs` green (3.1 min): 18 eng tests, 130 runtime tests, 4 Orders tests, 81 generator tests, 27 SDK tests (+1 CFW2005 test run separately: pass), 19 workerd tests (incl. 3 WT-D1 on the Orders sample with a local D1; parity with the fake through the golden file).
- **Sizes:** Orders upload 3,434.5 KiB uncompressed (3.35 MiB), gzip 1,280 KiB, budget 9,216 KiB. Hello 2,764.9 KiB (2.70 MiB; it dropped `System.Console`), budget 6.0 MiB. Orders adds System.Text.Json (224 KB), Encodings.Web, Pipelines, Memory, Linq.
- **Deviations (planned → actual):** generated `WorkersJsonContext` → user-declared context plus generated extensions (IMP-22); `cf d1 migrations apply <name>` → needs a database ID, so the sample pins one for local runs (IMP-28); `cf dev --persist-to` is not supported, so WT-D1 resets `.cloudflare/state`; batch failure index is -1 under `cf dev` (parity test normalises it); SDK stage-time ledger check → `eng/ledger-check.mjs` only (IMP-29). A stale `samples/HelloWorker/obj` kept an old trimmed `System.Console` until `bin`/`obj` were removed (build output only).
- **Deferred:** see IMP-30. No deploys in this chunk.
- **Decisions:** IMP-22 to IMP-30.


## 2026-11-26 — P1 gate fixes and e2e re-run `0gywnhcf`

- **Fixed (IMP-31..33):** teardown stops before Access if the Worker delete failed or the Worker is still listed (manifest kept; 2 unit tests); test hooks live in marked regions that `cfw-stage` strips from production builds, with `CFW2014` from stage, scan, `verify-stamp` and the e2e deploy step (5 tool tests, 1 e2e test); process-group registry kills only on a matching start-time/command fingerprint (1 new test); tracked results are sanitised (1 test). WT-QUICKSTART still targets `samples/HelloWorker` (template run in P5).
- **Verified:** `node eng/ci.mjs` green (3.4 min) before the commit `6e8b95b`.
- **Run `0gywnhcf`** (`node eng/e2e/cli/e2e.mjs hello`, exit 0; `eng/e2e/results/p1-hello-0gywnhcf.json`): stamp `dae21d66a180c331`; deployed Worker Startup Time 15 ms (version-reported 15 ms); upload 2,811 KiB raw / 1,035 KiB gzip; PT-COLD 10 runs CPU p50 79 / p95 162.5 / max 212 ms (budget 520), wall p50 80.5 / p95 165.3 / max 217 (budget 600), startup p50 18 ms; burst smoke 1,200 requests, 0 failures, 0 start-order violations. Teardown verified by exact name: Worker, Access app, policy and custom domain all gone.

## 2026-11-26 — P2 chunk b (KV, R2, Queues, cron, middleware, POCO JSON) and the deployed Orders leg `0gyyd41e`

- **Built (commit `5cf7b36`):** `KvNamespace`, `R2Bucket`, `QueueProducer<T>` (client-side limits), cron handlers (`CronContext`, `CFW0004`), queue consumers (`QueueBatch<T>`/`QueueMessage<T>`, ack/retry), middleware chain, POCO-as-JSON, host entries `scheduled` and `queue`, fragment bindings and triggers, test-kit `KvFake`/`R2Fake`/`QueueFake` and `TestHost.InvokeScheduledAsync/InvokeQueueAsync`, `samples/Jobs` (KV, R2, two queues, three cron handlers, middleware), ledger entry for Jobs. Decisions IMP-34 to IMP-41.
- **Verified:** `node eng/ci.mjs` green (3.7 min): 25 eng/e2e tests, 130 runtime, 4 Orders, 27 Jobs, 126 generator (incl. 31 AT-CFW0004 cases and trigger/middleware/POCO snapshots), 28 SDK, 29 workerd. New workerd suites on the Jobs sample under `cf dev`: WT-KV (3), WT-R2 (1), WT-QUEUE (4: ack, retry with attempts, single-message consumer, thrown exception), WT-CRON (2: via `/cdn-cgi/handler/scheduled`, including a failing handler). Tool tests: 6 for the host's binding import, 2 for the fragment/worker triggers. Jobs publishes at 3,458 KiB uncompressed (budget 9,216 KiB); the ledger lists two 7 KB facades it pulls in (`System.Collections`, `System.Security.Cryptography`).
- **Deviations (planned → actual):** spec fragment `bindings.kv({ name })` → `bindings.kv()` (rc.5 has no name for KV); cron "cf dev scheduled endpoint (verify)" → verified: `/cdn-cgi/handler/scheduled?cron=`; `cf d1 migrations apply … --remote` → no such flag (remote is the default); code fix for `CFW0004` → deferred; queue bodies other than JSON → not supported. First two attempts of the orders leg failed on the `--remote` flag and on observing the redacted log (the secret route was called before the tail attached); both tore down cleanly (D1, Access, Worker verified gone by name) and their result files were discarded.
- **Run `0gyyd41e`** (`node eng/e2e/cli/e2e.mjs orders`, exit 0; `eng/e2e/results/p2-orders-0gyyd41e.json`): Orders deployed at 3,497.88 KiB (gzip 1,274.12 KiB), Worker Startup Time 14 ms (gate 120). ET-MIGRATE: `cf d1 create` → `cf d1 migrations apply <id>` applied `0001_init.sql`; the second apply answered `[]` (idempotent). Smoke through Access: unauthenticated 403; with the token count 0, create 201, get 200, failing atomic batch 409 with the count unchanged, int64 read refused (422, text form returned). ET-SECRETS: the Worker read the uploaded throwaway secret (length and checksum match); the value is absent from 51 targets (fragment, config, Wrangler output, Worker folder, reports, run folder, deploy output, tail output); the tailed log shows `Reading the API token [redacted]`. ET-TAIL: `cf observability tail --worker` captured the JSON log event with `level,msg,category,invocation,handler` (`Created order 2 for Tail …`).
- **Teardown (order Worker → Access → D1) and verification:**
  ```
  cf workers delete cfw-e2e-0gyyd41e-orders: exit 0
  cf-access-policy remove: ok
  deleted d1 database cfw-e2e-0gyyd41e-db
  verify: worker cfw-e2e-0gyyd41e-orders: gone (workers 0 listed over 1 page(s))
  verify: access app cfw-e2e-0gyyd41e-orders: gone (apps 0 listed over 1 page(s))
  verify: access policies cfw-e2e-0gyyd41e-orders-service: gone (policies 0 listed over 1 page(s))
  verify: custom domain cfw-e2e-0gyyd41e-orders.cfapps.uk: gone (domains 0 listed over 1 page(s))
  verify: d1 database cfw-e2e-0gyyd41e-db: gone (databases 0 listed over 1 page(s))
  ```
  No KV or Queue resources were deployed (local only).

## 2026-11-26 — P2 review fixes (P2a review: 1 high)

- **Fixed (IMP-42):** (1) DI cycles through singleton/scoped services are detected over the full graph; the old cycle test registered types that were never requested as registered, so it tested a missing dependency — replaced by tests for singleton↔singleton, scoped↔scoped, transient↔transient and singleton→scoped→singleton cycles (the message names the cycle) and one for "reported once; no cycle without a loop". (2) D1 host shaping: 15 `node:test` cases for `cell`, `columnKind` (i, d, s, b, m), the 32-row and 8,192-byte thresholds (exact, one over, UTF-8 vs UTF-16), typed columns and schema safety; the host and `D1Fake` now measure UTF-8 bytes; a .NET test crosses 8 KB with few non-ASCII rows; WT-D1 now includes `/diagnostics/large` in the shared parity script (40 rows with a nullable integer column, a blob column with nulls, a column mixing integers and reals, integers beyond int32): identical on the fake and under `cf dev`. (3) `Status?`, `decimal?` casts fixed; GT cases for nullable and text enums and CFW0017 (info, build not failed). (4) Orders has a `[Secret]` (`ApiToken`); WT-D1 writes a generated value to the git-ignored `.dev.vars`, removes it afterwards, and asserts the Worker read it (length, checksum) and that the value is in no log line, fragment, size report, stage manifest, generated sources or response, with the redacted marker in the log. (5) `INSERT … RETURNING` `changes`, `GetInt32` overflow, the 100 KB statement limit, enum-as-text. (6) CFW2005: tests for a `ProjectReference` and for a transitive reference through another project; new target `_CloudflareGuardTestingTransitive`.
- **Verified:** `node eng/ci.mjs` green after the changes (full run: 25 eng/e2e, 135 runtime, 4 Orders, 27 Jobs, 132 generator, 30 SDK; the CI-3 run after the ledger update: 30 workerd including the Orders secret test; plus tool tests for D1 shaping). The ledger records the Orders growth (58 → 78 KB for `Orders.bin`: new routes and JSON metadata).

## 2026-11-26 — P3 chunk a (DEC-73 lending, then the Durable Object base)

- **Step 0:** a full `node eng/ci.mjs` on `5219ebf` was green (3.8 min).
- **DEC-73 outcome: lending works, no fallback.** WT-ASYNC-NEST (9 tests on `samples/Counter` under `cf dev`, where the Worker and its objects share the isolate): a Worker → DO RPC that awaits a fetch completes (lendings 2, maxNest 2); bursts K = 4 / 8 / 16 of nested calls with the same number of plain async requests interleaved, 5 bursts each: 40 / 80 / 160 requests, **0 failures, 0 FIFO violations, 0 lock timeouts, 0 hold timeouts**, lendings 40 / 80 / 160, maxQueue 7 / 15 / 31, isolate state ok; a DO → DO chain of depth 3 in bursts (maxNest 5); `Task.WhenAll` of outbound calls from the Worker and from a Durable Object; an error in the callee crosses back with its message and the lock is free afterwards; a plain request that arrives during a 1.2 s nested call queues behind the tree and then succeeds. **Negative control** (guarded test-hooks build, lending off, lock timeout 800 ms): HTTP 503 `X-CFW-Reason: lock-reentry` after 816 ms instead of a deadlock; with lending back on the same call works. The parked-time accounting is unit-tested (`park.test.mjs`, 5 cases): under `cf dev` the callee's time is active time, so a parked tree cannot be produced there. IMP-43.
- **Durable Objects (IMP-44..46):** generated JS classes, ready promise, RPC with JSON, SQL (typed rows through the D1 mapper path) and key-value storage with transactions, alarms, ids, stubs with generated RPC extensions, `CFW0011`, manifest `durableObjects`, fragment bindings/exports/rename, test-kit fakes. WebSockets, `DurableObject<TState>` and `DeletedDurableObject` are deferred (IMP-48).
- **Bug fixed on the way (IMP-47):** `isExitStatus` was used but not imported in `host.mjs` (latent since P1; surfaced by the first throwing Durable Object method; a throwing cron handler had only looked like a failed scheduled event).
- **Verified:** full `node eng/ci.mjs` green (4.1 min): 25 eng/e2e, 135 runtime, 4 Orders, 27 Jobs, 14 UT-DO (Counter.Tests), 155 generator (23 new GT-DO/CFW0011 cases and snapshots), 30 SDK, 47 workerd (9 WT-ASYNC-NEST, 8 WT-DO). Tool tests: park (5), config (2 new). **Counter** sample: 3,670.8 KiB uncompressed (3.58 MiB), gzip 1,368.8 KiB, budget 9,216 KiB; ledger updated.
- **Deviations:** `bindings.durableObject` only; `state: "created"` is not emitted (S5 shows storage alone suffices); `BlockConcurrencyWhileAsync` awaits its callback (DEC-74: nothing managed runs under the platform's `blockConcurrencyWhile`); unrelated requests do not run during a parked tree (they queue).

## 2026-11-26 — CFW0004 code fix

- Delivered the code fix (IMP-49): new project `Cloudflare.Workers.CodeFixes` with `CronCodeFixProvider`; the diagnostic carries the suggestion; packed into `Cloudflare.Workers` as a second analyzer asset (no new package dependency; the `Cloudflare.Workers` nuspec has none). 30 tests (AT-CFW0004): "Remove the seconds field" for `0 …`/`00 …` 6-field expressions, the seven macro forms, no fix for non-zero seconds, `@reboot`, `@every`, year fields and malformed input; the fixed source re-analyses without `CFW0004`. Generator tests 155 → 185. The spec and requirements still say "deferred in the POC" for this fix; they should be updated by the lead.

## 2026-11-26 — P2 gate fixes and the orders re-run `0gz2t2hy`

- **WT-HTTP (new, 10 tests, `samples/Http`, IMP-50):** routing (typed segment, 404 and 405 with `Allow: GET` and `GET, PUT`, catch-all), JSON in and out (and 400 for invalid JSON), request and response headers (repeated, two `Set-Cookie`), unhandled exception (500 problem+json, exactly one error log entry with type, message and stack), body cap 2,048 (exact cap 200, one byte more 413, also for a chunked body), cancellation (token fires once at invocation end; abort during a handler does not interrupt it; an abandoned queued request still runs: `request.signal` is not delivered under `cf dev`).
- **Queue consumers (IMP-51):** an explicit `Ack()` survives a later exception; undecodable messages are isolated per message. Tests: ack-then-throw, a mixed batch (valid, wrong shape, `null`, valid → valid ones acked, bad ones retried and logged with ids), nothing decodable (handler not called), a non-JSON frame (`error`). Jobs.Tests 27 → 30.
- **Sync handlers (IMP-52), secrets pattern (IMP-53):** Orders `DELETE /orders/{id}` guarded by `X-Api-Key`; `/diagnostics/secret` removed; unit tests (401/204/404, constant-time compare, missing secret → 500, redacted log) and the WT-D1 secret test with a generated `.dev.vars`; the parity script's "wrong method" step is now `PATCH` (the DELETE route exists).
- **Verified:** full `node eng/ci.mjs` green on the final tree (4.2 min): 25 eng/e2e, 135 runtime, 8 Orders, 30 Jobs, 14 UT-DO, 185 generator, 30 SDK, 57 workerd (10 WT-HTTP).
- **Run `0gz2t2hy`** (`node eng/e2e/cli/e2e.mjs orders`, exit 0; `eng/e2e/results/p2-orders-0gz2t2hy.json`): stamp `ecc80abc9bde9b19`, Worker Startup Time 15 ms, upload 3,532.74 KiB (gzip 1,285.18 KiB). ET-MIGRATE: first apply applied `0001_init.sql`, the re-apply answered `[]`. Smoke through Access: unauthenticated 403; count 0, create 201, get 200, failing atomic batch 409 with the count unchanged, int64 refused 422. **ET-SECRETS:** with the uploaded secret (`--secrets-file`): no key 401, wrong key 401, right key 204, unknown id 404; after `cf workers secrets update`: the new value 204 (twice) and the old value 401; both values absent from 52 targets (fragment, config, Wrangler output, Worker folder, reports, run folder, deploy output, secrets-update output, tail output). **ET-TAIL:** one JSON event captured with `level,msg,category,invocation,handler`, and the tailed logs show `the API key does not match [redacted]` and `authorised with [redacted]`.
- **Teardown (Worker → Access → D1) and verification:**
  ```
  cf workers delete cfw-e2e-0gz2t2hy-orders: exit 0
  cf-access-policy remove: ok
  deleted d1 database cfw-e2e-0gz2t2hy-db
  verify: worker cfw-e2e-0gz2t2hy-orders: gone (workers 0 listed over 1 page(s))
  verify: access app cfw-e2e-0gz2t2hy-orders: gone (apps 0 listed over 1 page(s))
  verify: access policies cfw-e2e-0gz2t2hy-orders-service: gone (policies 0 listed over 1 page(s))
  verify: custom domain cfw-e2e-0gz2t2hy-orders.cfapps.uk: gone (domains 0 listed over 1 page(s))
  verify: d1 database cfw-e2e-0gz2t2hy-db: gone (databases 0 listed over 1 page(s))
  ```

## 2026-11-26 — P3b: the deployed Counter leg, run `0gz3mfuz`

- **Run** (`node eng/e2e/cli/e2e.mjs counter`, exit 0; `eng/e2e/results/p3-counter-0gz3mfuz.json`): stamp `e1596d83584816c5`, Worker Startup Time 14 ms, upload 3,718.66 KiB (gzip 1,357.47 KiB); the script's namespace after deploy: `Counter` (sqlite). Two earlier attempts failed on a harness bug (a parameter shadowed `coldRuns`); both tore down and their result files were deleted.
- **ET-DO-LIFECYCLE (all pass):** RPC increment/get 5, 7, 7; the object's own `fetch`; `OnInitAsync` once for 10 concurrent first requests (inits 1); a plain error keeps its message and a `CFW:overloaded:` message maps to `Reason` through the real RPC; the alarm fired about 3 s after scheduling (polled), once, count reset; after a new version deploy the count was kept (7, then 8) and the object re-initialised once (inits 1 → 2).
- **Nested bursts (DEC-73, deployed):** K = 8 and 16, 50 bursts each: 400 + 800 requests, 0 failures, 0 `lock-reentry`. Worker/DO pairs on the same isolate: **0 of 1,200** (8 and 16 distinct DO isolates).
- **PT-COLD-DO / PT-COLD-CHAIN:** n = 10 valid runs each (fresh version, fresh Worker isolate, fresh object names), one vantage (this Mac, colo AMS-DOG). **Budgets exceeded** (IMP-54): DO CPU p50 235.5 / p95 423.5 / max 428 ms (budget 310), Worker wall p50 596.5 / p95 842.9 / max 905 (760); chain CPU p50 568.5 / p95 740.7 / max 742 (510), wall p50 1,084.5 / p95 1,233.5 / max 1,247 (960). Worker-only CPU p50 about 106 ms.
- **Harness:** `e2e counter`; DO namespace listing (`/workers/durable_objects/namespaces`) in the verify; `cf workers delete --force` removed the namespaces without a separate call.
- **Teardown (Worker → Access) and verification:**
  ```
  cf workers delete cfw-e2e-0gz3mfuz-counter: exit 0
  cf-access-policy remove: ok
  verify: worker cfw-e2e-0gz3mfuz-counter: gone (workers 0 listed over 1 page(s))
  verify: access app cfw-e2e-0gz3mfuz-counter: gone (apps 0 listed over 1 page(s))
  verify: access policies cfw-e2e-0gz3mfuz-counter-service: gone (policies 0 listed over 1 page(s))
  verify: custom domain cfw-e2e-0gz3mfuz-counter.cfapps.uk: gone (domains 0 listed over 1 page(s))
  verify: durable object namespaces of cfw-e2e-0gz3mfuz-counter: gone (namespaces 0 listed over 1 page(s))
  ```

## 2026-11-27 — P3 review fixes (CFW0013, lending tokens, park cap, tsc in CI)

- **CFW0013 (IMP-56):** `TransactionAnalyzer` (13 AT-CFW0013 tests: async lambda, task-returning method groups, `ValueTask`, any awaitable, explicit `Task`; accepted: sync lambdas and method groups; another method with the same name is ignored; no `AD0001`); runtime guard in `TransactionSync` (UT-DO-STORAGE, 2 cases, the write inside the body is rolled back); `Raw()` refuses 2^53 or more (test); `OnInitAsync` idempotence documented. IMP-48 corrected.
- **Lending tokens, park attribution, park cap (IMP-55):** `<isolate>:<holder>:<nonce>`; pure functions in `host-scheduler.mjs` with 12 node tests (`lending-token.test.mjs`: forged, stale, other isolate, client value, finished holder, unlocked caller, cap before/after/never, overlapping parks); WT-ASYNC-NEST gained 3 tests (the header never reaches managed code; a request carrying a guessed `x-cfw-parent` queues behind the parked holder, 664 ms, `lendings` 1; a call after the release is refused, `refusedParks` 1, `parks` 0) and the negative control now matches the token for `lock-reentry`.
- **tsc (IMP-57):** `eng/typecheck`, CI-0. Found 7 type errors, none a runtime bug (a possibly-undefined stack top in `cfw-scan.mjs`, `BodyInit` casts, an unchecked map get); a planted undefined name is reported. **`isExitStatus` history:** introduced in `b1c6974` (p1 review fixes), fixed in `664e7ab` (IMP-47 updated; the brief said IMP-51, which is the queue entry).
- **Other:** cron failure pinned to HTTP 500, body `exception`, managed `System.InvalidOperationException` in the log, no JavaScript `ReferenceError`; WT-DO alarm failure and platform retry (retry count 1 reported) plus UT-DO alarm failure; MT test that the package carries both analyzer assemblies and a consuming build has no `CS8034`, `AD0001` or `warning CS`; `ApiKey.Matches` fails closed for an empty header or secret (test); the abandoned-request cancellation test asserts only the invariant, the gap is recorded under IMP-50.
- **Deviations:** (1) the host JS limit in the MT size test went 64 → 96 KiB (the host is now 67.7 KiB: DO entries, tokens); the limit is a test constant, not a spec number. (2) `state: "created"` (IMP-45) is emitted: `cf build` accepts it and the deployed Counter leg re-run `0gz54bk0` (2 cold runs, 3 bursts; result file not kept) deployed two versions with it and passed ET-DO-LIFECYCLE; teardown verified by name. (3) There is no service-binding fetch import yet, so only the DO imports take the token. (4) The `tsc` config has `noImplicitAny` off (the tools are untyped JavaScript).
- **Verified:** full `node eng/ci.mjs` green (4.4 min): 25 eng/e2e, 135 runtime, 8 Orders, 30 Jobs, 18 UT-DO, 199 generator, 31 SDK, 61 workerd, plus tsc and 19 park/token node tests.

## 2026-11-27 — DO cold-start diagnosis (IMP-54): measurement, A/B, fix

- **The measurement was wrong (IMP-59).** `/cold` made two RPCs (the second, `Isolate()`, costs 19-66 ms warm) and the harness summed both DO events and charged the second to the Worker's wall; the chain had two cold objects instead of the spec's one. Both fixed: one RPC (`IncrementWithIsolateAsync`), first CPU-bearing event only, chain = Worker + one object. The spike's own method matches: first DO event of the object, Worker warm for `do`, fresh version for `chain`.
- **A/B, all from one vantage (AMS), same day, interleaved runs.** First-RPC CPU of the object (p50 / p95, ms), n in brackets:

  | Variant | p50 | p95 |
  | --- | ---: | ---: |
  | (a) S2 spike Counter, warm Worker, fresh name (30) | 88 | 121 |
  | (a) S2 spike, fresh version, `/do` (10) | 80 | 133 |
  | (a) S2 spike, fresh version, `/chain`: DO event (10) | 80.5 | 115 |
  | (b) product minimal DO: sync RPC, constant (30) | 93-103 | 134-194 |
  | (b) + `norpc` (boot only) / `nocall` (create + init) | 91 / 91.5 | 169 / 168 |
  | (b) + host features off (sched, linger, beat, init) | 93.5 | 151 |
  | (b) + nursery 1 / 4 / 8 MiB / default (gc0) | 110 / 103.5 / 101 / 92 | 166 / 179 / 117 / 176 |
  | (b) + first `Utf8JsonWriter` / `Utf8JsonReader` / `JsonDocument` | 111.5 / 118.5 / 120 | 181 / 169 / 197 |
  | (b) + one-argument RPC, before the fix | 127.5-131 | 215-223 |
  | (b) + one-argument RPC, after the fix | 107.5 | 194 |
  | (b) + SQL: init / one query / both | 116-129 / 122-140 / 124-141 | 186-206 / 223-229 / 217-273 |
  | (b) + SQL, `jssql` (platform share) | 95.5 | 191 |
  | (c) Counter, warm Worker, fresh name (30), before / after the fix | 169.5 / 158.5 | 236 / 256 |
  | (c) Counter, fresh version (10), before / after the fix | 170.5 / 164 | 271 / 213 |

  Worker CPU (fresh version): spike 82 / 173, product 84-120 / 150-250. Raw data: `eng/e2e/results/perf-*.json`.
- **Sizes (`size-report.json`, spike `dotnet/` folder).** Spike 3,716 KB (wasm 1,567 KB, CoreLib 1,372, STJ 209); PerfDo 3,464 (wasm 1,236, CoreLib 1,333, STJ 170, Cloudflare.Workers 82); Counter 3,795 (wasm 1,237, CoreLib 1,416, STJ 241, Cloudflare.Workers 109, Counter 103, System.Private.Uri 60 against 10, System.Linq 16). The product closure is not larger than the spike's except for the Counter's own code, Uri and STJ (+32 KB over PerfDo's), so it is not the cause of the floor.
- **Fix** (tests: 159 runtime, 200 generator, 12 `lending-token` node tests unchanged, 24 new `RpcJsonTests` cases): zero-parameter methods skip the argument parse; `RpcArgs` and `RpcJson.Read/Quote` replace `JsonDocument`/`RpcContext` in the RPC envelope; `D1Client.WriteRequest` builds its text by hand. No change to DEC-67 (nursery 2 MiB). Test-hook experiment flags and `perf` legs: IMP-60.
- **Corrected PT-COLD-DO / PT-COLD-CHAIN, run `0gza4fdj`** (`eng/e2e/results/p3-counter-0gza4fdj.json`, n = 10 each, one vantage): DO first RPC CPU p50 205.5 / p95 304 / max 319 (budget 310); Worker wall p95 631 (760). Chain CPU p50 267.5 / p95 382 / max 404 (510); wall p95 632 (960). Both inside the budgets at p95; the DO number has a 2 % margin. `p3-counter-0gz3mfuz.json` is superseded.
- **Tests added** from the review: outbound park cap (`/__cfw/park-cap`, WT-ASYNC-NEST: cap 300 ms credits about 300 ms of a parked wait, default cap credits the whole wait); forged lending tags through the DO `fetch` and RPC entries (`/__cfw/forge`, four guesses each, all queue behind the parked holder, `lendings` stays 1).
- **Teardown:** every leg verified by name (worker, Access app, policy, domain, DO namespaces gone); the failed first spike attempt left Access, removed by `e2e teardown`, after which teardown treats `[10007]` as gone.
- **Verified:** full `node eng/ci.mjs` green (4.1 min): 25 eng/e2e, 159 runtime, 8 Orders, 30 Jobs, 18 UT-DO, 200 generator, 31 SDK, 64 workerd (15 WT-ASYNC-NEST), tsc clean.

## 2026-11-27 — P4: Workflows (local), ET-WF (deployed) and the P3 envelope follow-ups

- **Delivered (IMP-61..63):** the Workflow surface (`Workflow<TIn,TOut>`, `WorkflowStep`, `WorkflowBinding`/`WorkflowInstance`, `StepConfig`), `WorkflowGenerator` (dispatcher, manifest `workflows`, fragment `bindings.workflow`/`exports.workflow` with the account-unique name `<worker>-<name>`, generated `WorkflowEntrypoint` classes in `worker.mjs`), the host protocol (`RunWorkflowAsync`, `RunCallbackAsync`, `wfStep`, `wfClient`), `JsonInfoRegistry` for step results, the analyzers CFW0002 and CFW0005, the simulator of the test kit, `samples/Onboarding` (a retried step, a sleep, an approval event with a timeout, two steps in `Task.WhenAll`), `e2e wf`.
- **Tests (new):** UT-WF-STEP/UT-WF-CLIENT 13 (simulator: memoisation, retry with recorded backoff, scripted failure and result, non-retryable, sleep, event delivery before and after the wait, timeout, forced timeout, replay after eviction with 2 runs, terminate/restart, create/get/batch/duplicate/missing); GT-WF 6 and AT-CFW0002/0005 32 (generator and analyzer: 227 generator tests in all); 7 node tests of the JS imports; WT-WF 5, WT-WF-EVENT 2, WT-ASYNC-NEST workflow cases 2 under `cf dev`; envelope tests (24 → 49 cases) for lone surrogates, longs, NaN.
- **DEC-73, Workflows (IMP-61, IMP-62):** *lending:* not used; the run releases the lock while it waits on a `step.*` call and takes it back before it continues. *Parked time:* the wait is not held time (the holder's `parkedMs` grows by the whole wait) and is uncapped; with a hold timeout of 300 ms a run slept 2.5 s: `holdTimeouts` 0, state `ok`, five plain requests answered in 152 ms during the sleep. *Two instances:* 4 instances (different sleeps, half with a retried step) plus 10 interleaved plain requests: 0 lock timeouts, 0 hold timeouts, 0 FIFO violations, `wfParks` 20, `wfResumes` 17, `wfReparks` 1, every instance complete with both parallel steps. *Found and fixed:* a run's continuation after `waitForEvent` ran in the request that sent the event and used another request's step stub ("Cannot perform I/O on behalf of a different request"); the import now continues in its own context and runs Mono's pending entries there.
- **ET-WF, run `0gzeu2aa`** (`eng/e2e/results/p4-wf-0gzeu2aa.json`): stamp `7d11a0387c70626b`, startup 29 ms, upload 3,508 KiB. The instance went Queued → Running; its account step failed once and was retried (platform record: two attempts, config `retries {limit 4, delay 50, constant}`), slept 8 s, reached the approval wait after 12 s; a plain request during the wait answered in 108 ms; after the event the instance was `Complete` with `accountId`, `approvedBy: grace`, `attempts: 2`, both notifications; the platform's step records are `create-account-1(step)`, `cool-off-1(sleep)`, `await-approval-1(waitForEvent)`, `welcome-email-1(step)`, `provision-1(step)` (it numbers step names); `runs` 1. Two earlier attempts of the leg (`0gze9vu6`, `0gzejvzx`) failed on the harness (it looked for the unnumbered step name) and were torn down the same way; their result files were deleted.
- **Teardown (Worker → Workflow → Access) and verification, run `0gzeu2aa`:**
  ```
  cf workers delete cfw-e2e-0gzeu2aa-wf: exit 0
  cf workflows delete cfw-e2e-0gzeu2aa-wf-onboarding-workflow: exit 0
  cf-access-policy remove: ok
  verify: worker cfw-e2e-0gzeu2aa-wf: gone (workers 0 listed over 1 page(s))
  verify: access app cfw-e2e-0gzeu2aa-wf: gone (apps 0 listed over 1 page(s))
  verify: access policies cfw-e2e-0gzeu2aa-wf-service: gone (policies 0 listed over 1 page(s))
  verify: custom domain cfw-e2e-0gzeu2aa-wf.cfapps.uk: gone (domains 0 listed over 1 page(s))
  verify: workflow cfw-e2e-0gzeu2aa-wf-onboarding-workflow: gone (workflows 0 listed over 1 page(s))
  ```
  `cf workflows delete --force` is needed (a Workflow outlives its Worker); no DO namespaces are involved.
- **Deviations (planned → actual):** lend while parked → release while parked (IMP-61); `RunWorkflowAsync(typeId, envH, eventJson, stepH)` → payload, timestamp and instance id as separate arguments plus the invocation token; `SendEventAsync<T>(type, payload, JsonTypeInfo<T>)` → no type info (registry); the Orders `OrderWorkflow` → `samples/Onboarding` (no D1, ET-WF's resource list); host JS now 81.8 KiB (limit 96).
- **Deferred (IMP-63):** CFW0002 code fix and the unawaited-step / mutated-capture checks (Should), CFW0002 in helper methods (Could), Durable-Functions façade US-WF-08 (Could), instance listing US-WF-09 (Should), typed-column step outputs above 8 KB (Should); replay after hibernation was not observed locally or deployed (simulator only).

## P4 gate fixes (release only when quiescent, resume without a timeout, replay evidence, US-WF-07)

- **Quiescent release (IMP-65).** First attempt (check `monoEntries.size` right after one microtask) never released: Mono arms a short bookkeeping timer after every managed yield, so every park was kept and an approval request queued behind the parked run until the lock timeout (503). Fixed by one bounded wait (≤ 50 × 2 ms, before the park, not while parked) for the Mono entries and imports to drain. WT-WF now shows: normal run `wfKept 0`, `parkedWithMono 0`, `parkedWithImports 0`; a run with a pending `Task.Delay` (Onboarding `TimerMs`) keeps the lock (`/__cfw/holder` non-null, `wfKept 1`, `keptWithMono 1`) and still completes.
- **Resume without timeout.** WT-WF: with the lock timeout shortened to 300 ms and a 1.8 s plain request holding the lock when the sleep ends, the run waits `maxResumeWaitMs 1402` and resumes, `lockTimeouts 0`.
- **Never resume in an unusable runtime.** WT-WF with `/__cfw/suspect?set=1` while a run sleeps: `wfAborted 1`, the instance ends `Errored` with `CFW:workflow-run-aborted`, no step after the sleep ran. Under `cf dev` the platform does not replay (it fails the instance); only the suspect case is tested (dead and recycled share `runtimeUsable()`).
- **FIFO check** now ignores resume tickets (they jump the queue on purpose); 4 instances + 10 plain requests: `fifoViolations 0`.
- **US-WF-07:** 28 new analyzer tests (CFW0019, CFW0020) and 8 code-fix tests (value and task wrapping, unique names, fix-all, no fix for `Task.Delay`/`Random`/non-async).
- **Full CI:** green, 5.0 min (generator 309, workerd 76, tool tests including the corrected `workflowStepCall(parent, …)` signature).
- **ET-WF re-run `0gzi6haj`** (`eng/e2e/results/p4-wf-0gzi6haj.json`): main instance as before; second instance sleeping 240 s: one entry invocation, wall 244.4 s, CPU 256 ms, step-effect lines once each, **no replay**. Two earlier runs of the new analysis (`0gzhl5jz`, `0gzhvxmj`) counted the main instance's last invocation and the engine's `(this)` sub-events; the filter was corrected, their result files deleted. All three were torn down and verified by name (Worker, Access app, policy, custom domain, Workflow gone).
- **Deviations:** a replay case for WT-WF by restarting `cf dev` mid-sleep was not built (the local engine fails an aborted run instead of replaying it, and the simulator keeps state only inside one process); the "recycled" and "dead" abort tests are covered by the suspect test through the shared check. Decision log: IMP-63 corrected, IMP-65 added.


## P4 quiescence fixes (IMP-67)

- One macrotask yield before the first quiescence check, then check, bounded wait, check. WT-WF cases with the timer or fetch armed in the same stretch as the step call (`Task.Delay`, fetch, `WhenAll(step, Delay)`, `WhenAll(step, Fetch)`) keep the lock (`wfKept` 1, `keptWithMono`/`keptWithImports` 1); a 20 ms timer drains before the release. `armedWhileReleased` is 0 in WT-WF and WT-ASYNC-NEST over 9 consecutive runs of `wf.test.mjs`. A first, broader definition (any arming while nobody holds the lock) counted the tail of a finishing call during the hand-off between two calls (queue 4, one call in flight) and failed 1 run in 3; it was narrowed to what can only be a released run's (IMP-67).
- Full CI green (4.5 min, workerd 81, generator 327). ET-WF re-run with a 20 s sleep (`0gzjwwll`, `CFW_E2E_LONG_SLEEP_MS`): complete, each step's side-effect line once, one entry invocation (CPU 14 ms, wall 21 s), torn down and verified by name.

## P5 Tooling

- **Analyzers (IMP-66):** table in `docs/dev/analyzers-status.md`: CFW0001–CFW0017 and CFW0090 delivered (no Must deferred), CFW0018 delivered with a rename fix; 20 of 20 diagnostics have a docs page.
- **Templates (IMP-68, IMP-69):** pack, 7 templates, `.vscode`, mandatory `predeploy`; CI-4 runs TT-ITEMS (10), TT-PROJECT/TT-VSCODE/TT-AOT (14) and WT-QUICKSTART (3). Local run times: items 34 s, project 108 s (the AOT publish 35 s), quickstart 23 s.
- **ET-QUICKSTART, run `0gzlqw92`** (`eng/e2e/results/p5-quick-0gzlqw92.json`): negative check first (`CloudflareTestHooks=true npm run predeploy` exit 1, `CFW2014: test-hook seam (host-test-hooks) in a build without CloudflareTestHooks`); Access app and policy applied; `npm run deploy` (predeploy: build, bundle, scan 0 findings with 9 accepted, stamp check) deployed `cfw-e2e-0gzlqw92-quick` (startup 14 ms, upload 3,251 KiB, gzip 1,172 KiB); anonymous 403; with the service token `/hello/Ada` 200 `Hello, Ada!` (211 ms) and `/hello/Ada/json` 200.
  ```
  cf workers delete cfw-e2e-0gzlqw92-quick: exit 0
  cf-access-policy remove: ok
  verify: worker cfw-e2e-0gzlqw92-quick: gone (workers 0 listed over 1 page(s))
  verify: access app cfw-e2e-0gzlqw92-quick: gone (apps 0 listed over 1 page(s))
  verify: access policies cfw-e2e-0gzlqw92-quick-service: gone (policies 0 listed over 1 page(s))
  verify: custom domain cfw-e2e-0gzlqw92-quick.cfapps.uk: gone (domains 0 listed over 1 page(s))
  verify: durable object namespaces of cfw-e2e-0gzlqw92-quick: gone (namespaces 0 listed over 1 page(s))
  ```
- **Found on the way:** the spec's `scan` script failed on a clean build (fixed in `cfw-scan`, IMP-69); `dotnet new` item options `--type` and `--output` are reserved (renamed, IMP-68); the first build of a generated project from a stale NuGet settings cache after an invalid `nuget.config` (an MSBuild node kept the broken file): the tests disable node reuse.
- **Deviations:** none of the host files were touched. The P4 hardening (exact `armedWhileReleased` on the suspended-step path, repark test) was done after P5 as `9275795` (IMP-70).

## Minimal service binding (IMP-72)

- `ServiceBinding` (fetch only) end to end: attribute, struct, host import with the DO-fetch park and lending rules, manifest and fragment (`bindings.worker({ worker })`, verified in the `@cloudflare/config` rc.4 types and by `cf dev`), test-kit fake, `cfbinding --kind service`. `samples/Services` is a self binding (one Worker per `cf dev`). WT-SVC: 9 cases, lending 5/5 and `refusedLends` 0 for an async callee, 503 `lock-reentry` after 808 ms with lending off, 24 concurrent calls FIFO with no timeout. The `lockTimeouts` and `holdTimeouts` counters are lifetime counters: tests compare the difference.
- Deviation: the URL overload returns a `FetchResponse` (readable), not a `WorkerResponse` as the brief said; the `WorkerRequest` overload returns a `WorkerResponse`.


## P6: `samples/Todo` model sample and its deploy scenario

- **Built:** `samples/Todo` (`src/Todo.Worker`, `tests/Todo.Tests`, `tests/CfDev`), started from `dotnet new cfworker`: six routes on D1 (integer id, `Migrations/0001_init.sql` with the `(completed, id)` index, cursor paging), problem+json with field errors, exactly one structured log entry per operation (success, rejection and D1 failure: `outcome=error`, 500 problem+json, exception type), a "Known workarounds in this sample" table in the README, and `docs/dx-feedback/todo.md` (22 findings). `eng/e2e/scenarios/todo.mjs` (`e2e todo`, `e2e todo --readme`), `eng/e2e/test/todo.test.mjs`, `samples/Todo` added to `Cloudflare.Workers.slnx`.
- **Verified:** 32 unit tests (`D1Fake`, about 1 s), 4 `cf dev` integration tests (random port, killed by PID; the developer's own `.cloudflare/state` is moved aside and restored), 3 harness unit tests.
- **Deployed, harness path, run `0gzplaqo`** (`eng/e2e/results/todo-0gzplaqo.json`): D1 and remote migrations (re-apply a no-op), Access first, the sample's `npm run deploy`, anonymous 403, CRUD, validation, paging, 404 problem+json with the service token, `cf observability tail` captured one structured line (no todo text). Startup 29 ms, upload 3,578 KiB (gzip 1,302 KiB). Re-run after the review fixes, `0gzq6r6u`: same result, upload 3,582 KiB, startup 16 ms, two `stamp ok:` lines.
  ```
  cf workers delete cfw-e2e-0gzplaqo-todo: exit 0
  cf-access-policy remove: ok
  deleted d1 database cfw-e2e-0gzplaqo-db
  verify: worker cfw-e2e-0gzplaqo-todo: gone (workers 0 listed over 1 page(s))
  verify: access app cfw-e2e-0gzplaqo-todo: gone (apps 0 listed over 1 page(s))
  verify: access policies cfw-e2e-0gzplaqo-todo-service: gone (policies 0 listed over 1 page(s))
  verify: custom domain cfw-e2e-0gzplaqo-todo.cfapps.uk: gone (domains 0 listed over 1 page(s))
  verify: d1 database cfw-e2e-0gzplaqo-db: gone (databases 0 listed over 1 page(s))
  ```
- **Failed run `0gzpjoko` (first attempt):** the deploy itself worked, but my scenario required two `stamp ok:` lines and the project I had generated printed one (cause: a stale template hive, DX F-01/F-18; the packed template is correct). The `finally` block tore down Worker, Access and D1 and verified all three by name ("gone"). Its results file contained only that failure and no smoke result, so it was deleted as misleading evidence; its facts are recorded here. The later review also found `cloudflare.config.ts` chose the deployed D1 binding from `CFW_WORKER_HOST`, so the README's deploy path would have bound the local database id.
- **README deploy path, run as written** (`e2e todo --readme`: the harness creates Access first, then runs the README's `## Deploy` and `## Tear down` blocks unchanged in a clean shell, replacing only the three placeholder names): `0gzq0r06` failed (no `TMPDIR` in the clean shell: NuGet could not lock `/tmp/NuGetScratch`; torn down and verified, results kept), `0gzq2qy2` deployed and passed the smoke but its tear-down block failed (the block did not set `CFW_WORKER_NAME`; the harness `finally` removed everything, results kept), and **`0gzq4r0i` passed completely** (`eng/e2e/results/todo-readme-0gzq4r0i.json`: deploy block, anonymous 403, CRUD and validation smoke, tail line, tear down block exit 0, version `d1978e57`, startup 16 ms, upload 3,582 KiB, two stamp lines):
  ```
  README tear down block: exit 0   (Worker deleted, then the database; Access is removed by the harness afterwards)
  cf-access-policy remove: ok
  verify: worker cfw-e2e-0gzq4r0i-todo: gone (workers 0 listed over 1 page(s))
  verify: access app cfw-e2e-0gzq4r0i-todo: gone (apps 0 listed over 1 page(s))
  verify: access policies cfw-e2e-0gzq4r0i-todo-service: gone (policies 0 listed over 1 page(s))
  verify: custom domain cfw-e2e-0gzq4r0i-todo.cfapps.uk: gone (domains 0 listed over 1 page(s))
  verify: d1 database cfw-e2e-0gzq4r0i-db: gone (databases 0 listed over 1 page(s))
  ```
- **Deviations:** the README's tear down deletes the database before the harness removes Access (planned order Worker, Access, D1), because the README is run as written; the database is not behind Access. The sample sits in `samples/Todo/src` and `samples/Todo/tests`, not the flat `samples/<Name>` plus `tests/<Name>.Tests` layout of the other samples (files outside the sample were out of scope); the test project references the packaged `Cloudflare.Workers.Testing`.
- **Decision log:** IMP-73.

## Orders: test caps, hang diagnosis, ledger, e2e resources (IMP-73)

- The 920 s run was a **machine sleep** (pmset: Sleep 07:25:38, DarkWake 07:41:00 = 922 s; test 920.8 s). 40 stress iterations plus 30 suite runs: no hang; host counters all zero. Caps and a monotonic `deadline` added so a sleeping or wedged machine cannot make a test run long without a hard stop. Workerd suites after the change: 98 passed.
- Ledger: Orders measured 3,789,988 B (gzip 1,409,097); new assemblies explained (IMP-73). e2e: names, verify, teardown and the Orders leg know the workflow, the queue and the Durable Object; untested against the account.

## SDK DX fix round (IMP-74)

- F-02, F-14, F-21, F-05 (docs) and the queue name as listed in IMP-74; F-18 is the by-design double `stamp ok:` (documented in the DX file). The DX file has a new "Resolved in" column (only those cells filled).
- New SDK behaviour: `CFW_QUEUE_<NAME>` queue renames (fragment + host mapping), the `CloudflareWorkerProject` marker and Worker-only analyzers. Tests: generator 378 (both project kinds for each Worker-only rule, structured literals), report-config 17, WT-ORDERS-QUEUE, TT-PROJECT (+ stdin-closed `dotnet new`, D1 config, README), e2e lib 17.

## Final deployed verification on 0175fd6 (e2e: final verification on 0175fd6)

Tree: `0175fd6` plus the e2e harness fixes below. Account before and after: 0 `cfw-e2e-` Workers, Access apps and policies, custom domains, D1 databases, queues, Workflows and DO namespaces (`e2e reap --older-than-hours 0` lists none; the whole account holds 0 workers, apps, D1 databases, queues and Workflows). The `cfnet-spikes` token was not touched. No `cf dev`, `workerd`, wrangler or e2e process is left.

| Leg | Run | Stamp (`stamp ok`) | Result |
| --- | --- | --- | --- |
| `e2e hello` | `0gzrm82a` | `d8851bf9d445632a` | pass: startup 14 ms (version-reported), upload 2,871 KiB (gzip 1,053), anonymous 403, token 200s; PT-COLD n=9 valid: CPU p50 111 / p95 206.6 / max 223 ms (budget 520), wall p50 112 / p95 208 / max 225 (600); bursts K=8/16: 0 failures |
| `e2e todo` | `0gzsb0lu` | `d471e411621b79f2` (folder stamp of the deployed build) | pass after 3 intermittent failures (below): CRUD, validation, paging, filter, delete, tail; startup 16 ms, upload 3,582 KiB (gzip 1,303) |
| `e2e quick` | `0gzsd5se` | two `stamp ok` lines asserted | pass: negative CFW2014 check exit 1; `npm run deploy` startup 25 ms, upload 3,252 KiB; `/hello/Ada` 200 |
| Counter PT-COLD-DO | `0gzsgdfu` | (build `2cf00f5144b74241`) | n=34 valid (2 excluded: answered by another version) |
| Counter PT-COLD-CHAIN | `0gztygix` | `2cf00f5144b74241` | n=36 valid; lifecycle, nested bursts K=8/16: 0 failures, 0 lock-reentry |
| `e2e orders` | `0gzupxgc` | `28b01444c3cc0004` | pass: migrations 0001+0002, Counter DO sequence 1, OrderWorkflow reserve/charge/shipped/complete, timeout path (5 s) `shipping-timeout`, queue `cfw-e2e-0gzupxgc-orders-q` consumed (`placed` recorded) and deleted, ET-SECRETS rotate, tail; startup 27 ms, upload 3,717 KiB (gzip 1,350) |

**PT-COLD (this Mac, AMS, one vantage; n = valid runs):**

| | n | CPU p50 / p95 / max (budget) | runs over the CPU budget | wall p50 / p95 / max (budget) | runs over the wall budget |
| --- | --- | --- | --- | --- | --- |
| DO activation (first RPC CPU of the object) | 34 | 209 / 392.5 / 497 ms (310) | 8 of 34 | 565.5 / 832.4 / 960 ms (760) | 4 of 34 |
| Chain (Worker + DO first RPC CPU) | 36 | 337 / 550.5 / 636 ms (510) | 3 of 36 | 589 / 811.8 / 894 ms (960) | 0 of 36 |

**Both CPU budgets are exceeded at the 95th percentile with n >= 30** (the P3 gate's 304 vs 310 came from n = 10); the chain wall budget holds, the DO wall budget does not. To be handled by the lead (§20.4 rows, budgets or the DO cold-start work), not changed here.

**Findings and harness fixes (test side only, no product change):**
- Todo: three intermittent failures before the final pass: `DELETE` answered 403 once (`0gzrul8n`), `PUT`/complete answered 500 once (`0gzrxglb`), and the tail step failed with `getaddrinfo ENOTFOUND` (`0gzs6s00`). The scenario now logs the identity of an unexpected 5xx or 403 (server, `x-cfw-reason`, cf-ray, body), retries a request that cannot resolve or connect, and on failure prints the error events of Workers Logs. Five later runs (4 clean passes after the 500) did not reproduce the 403 or the 500: not explained, not reproduced; the DNS failure was the harness (a new custom domain not yet resolvable by the system resolver).
- Counter: one `cf deploy` hung to its 10 min cap in PT-COLD-CHAIN run 16 (`0gzsgdfu`); the leg now retries a timed-out cold-run deploy once and has `--kinds do,chain`; the chain was measured in a second leg.
- Orders teardown: the first deployed Orders run (`0gzuj0pu`, all checks passed) could not delete the Worker (`[10064]` it is a queue consumer) nor the queue (`[11005]` a Worker still binds it). Teardown now detaches the Worker as a consumer, deletes the Worker, the Workflow, then the queue; that run was torn down by hand with the new code and verified gone; the Orders leg was re-run (`0gzupxgc`) and ends clean. A timeout-path check was added to ET-ORDERS-FLOW.

## DX round review fixes (IMP-75) and the republish comparison

- Commit `26bd4e8`: CFW0006 scope, CFW0021, MT-SCOPE, queue override validation (CFW2015/CFW2016), reserved `CFW_` binding names, F-22 cell. Full CI green (8.7 min; generator 389, report-config 23, MT-SCOPE 4, TT-PROJECT 15).
- **Republish comparison (hello, Todo) against the bundles deployed in the final verification:** the stamps differ (hello `d8851bf9d445632a` -> `14cffc605f217b54`, Todo `d471e411621b79f2` -> `0cedc5527821d583`). Only 4 files per bundle differ: `build-info.generated.mjs`, `dotnet/boot.generated.mjs` (which carries the assembly hashes), `Cloudflare.Workers.bin` and the application `.bin`; the host scripts and `worker.mjs` are byte-identical. The managed files differ in 98-148 bytes each, all in the PE checksum (offset 136), the module version id (16 bytes), the commit hash in the `InformationalVersion` attribute (40 bytes) and the debug directory (checksums): no IL byte differs. So the code is the same, but **the stamp changes with every commit** (SourceLink embeds the commit id), which makes a stamp comparison meaningless across commits. As the bytes are not identical, hello and Todo were re-run on the new tree: hello `0gzvwki9` (stamp `14cffc605f217b54`, startup 20 ms, PT-COLD n=10 CPU p50 90 / p95 170 / max 171 ms, bursts 0 failures) and Todo `0gzw4u4a` (stamp `0cedc5527821d583`, startup 21 ms, all smoke checks and the tail passed), both torn down and verified gone; `e2e reap` lists nothing; no process is left. During Todo's readiness wait the platform answered `522` three times and `1104` once before the Worker answered 200 (edge propagation of a new custom domain): this is probably what the earlier one-off 403 and 500 were; the harness logs such answers now.

## DO cold-start decision data (IMP-76): minimal DO, AOT Counter, no-storage Counter

Measurement only, no product change (the Counter sample has a test-build switch `-p:CfwPerfNoSql=true`; the normal build is unchanged). Runs `0gzxhsav` (perfdo min), `0gzxw5hm` (Counter AOT, `e2e counter`), `0gzzvqhz` (Counter JIT baseline), `0gzzcnbg` (Counter, no storage), all torn down and verified gone by name. Budgets are DEC-37's (§5.2); "DO" CPU is the first RPC event of the object, "chain" is Worker + that event, wall is the Worker's wall. Each cell has n >= 30 valid runs (fresh Worker isolate, fresh activation, version matches).

| Cell (this Mac, AMS, one vantage, fresh version per run) | n | CPU p50 / p95 / max ms | over CPU budget | Worker wall p50 / p95 / max ms | over wall budget |
| --- | ---: | --- | ---: | --- | ---: |
| Minimal product DO (one sync RPC, no SQL, no JSON), DO (CPU 310, wall 760) | 31 | 129 / 213 / 263 | 0 | 511 / 655 / 657 | 0 |
| Minimal DO, chain (CPU 510, wall 960) | 31 | 261 / 385.5 / 447 | 0 | 511 / 655 / 657 | 0 |
| Counter, JIT, `/do-first`, DO | 32 | 223.5 / 392.8 / 397 | 10 | 625 / 809.8 / 852 | 5 |
| Counter, JIT, `/do-first`, chain | 32 | 322 / 484.5 / 523 | 1 | 625 / 809.8 / 852 | 0 |
| Counter, JIT, no storage in the first event (test build), DO | 32 | 137.5 / 271.2 / 297 | 0 | 495.5 / 640.2 / 727 | 0 |
| Counter, JIT, no storage in the first event, chain | 32 | 266.5 / 372.6 / 405 | 0 | 495.5 / 640.2 / 727 | 0 |
| Counter, **AOT** (`CloudflareAot=true`), PT-COLD-DO | 32 | 161.5 / 297.8 / 373 | 1 | 615 / 846.2 / 972 | 4 |
| Counter, **AOT**, PT-COLD-CHAIN | 32 | 287.5 / 406.7 / 560 | 1 | 631 / 855.3 / 963 | 1 |

- **Minimal DO holds the budget** with margin (p95 213 against 310; chain 385.5 against 510; wall 655 against 760). It is slower than the earlier A/B of (b) (93-103 / 134-194): the platform drifted up today (its Worker CPU p50 is 126). Compare cells of the same hour only.
- **Storage in the first event is the cost.** Counter without SQL/KV use in its first event (`OnInitAsync` and the RPC) p95 271 / chain 372.6, none over budget; the same Counter with its normal init (three `CREATE`/`INSERT` statements, one KV write) and one SQL RPC: p95 392.8 / chain 484.5, 10 of 32 over the DO CPU budget. About 86 ms at p50 and 120 ms at p95 are the managed SQL/KV first-use path. The same builds, run back to back (not run-by-run interleaved: a variant needs its own deployment).
- **AOT Counter** p95 DO 297.8 (JIT 392.8), chain 406.7 (484.5): inside the CPU budgets at p95, one run over each at the max (373, 560); wall p95 846 / 855 (JIT 810 / the earlier 812): the DO wall budget is still exceeded by 4 runs (AOT reduces CPU, not wall). Upload **11,048 KiB (10.79 MiB)** against the AOT Orders budget of 10.5 MiB (the spec's AOT size budget; Counter's own `CloudflareSizeBudgetKB` is 9,216): **over by 0.29 MiB**; JIT is 3,747 KiB. Startup **38 ms** against the AOT gate warn 110 / fail 200: pass. ET-DO-LIFECYCLE and the nested bursts passed on the AOT build; `cfw-scan` 0 findings.
- **An unexplained failed leg:** the first Counter JIT baseline (`0gzythsk`) got HTTP 503 on all 32 runs and the readiness loop (hence n=0); a second, identical leg minutes later passed. Its result file was removed. Not reproduced locally (`cf dev` answers 200 for `/do-first`).
- **Harness changes:** `perf` interleaves version-mode plan items round-robin, retries a timed-out `cf deploy` once (the first minimal-DO leg lost 30 runs to a 10-minute `cf deploy` hang at run 31) and prints the reason and body of an excluded answer; `e2e counter` takes `--publish-args`.

## The 503 of the Counter JIT baseline and the Todo one-offs (IMP-77)

- **Counter JIT baseline `0gzythsk` (32 x HTTP 503): not our host, and not the platform: a broken bundle, caused by our publish flow.** The failed run's result file was removed earlier, so the identity was recovered from Workers Logs (still retained, also for a deleted Worker) and reproduced. Evidence: every invocation of all 33 versions has outcome `exceededMemory`, status 503, CPU 130-240 ms, and no `X-CFW-Reason` (the platform's answer is `text/plain` `error code: 1102`, `server: cloudflare`; the host's own 503 is problem+json with a reason). The error events of each request: `MONO interpreter: NIY encountered in method System.OutOfMemoryException:.ctor`, `[MONO] * Assertion: should not be reached ... interp.c:4135`, `MONO_WASM: mono_wasm_load_runtime () failed`, `Worker exceeded memory limit.`: the runtime never started, no DO event, no `dotnet.started`. Its deploy reported upload gzip 1194.5 KiB (a good JIT Counter: 1366.3), the same raw size.
- **Root cause.** That leg published the JIT Counter right after the AOT leg published it. The publish is incremental; `bin/Release/net11.0/publish/wwwroot/_framework/Counter.dll` and `obj/Release/net11.0/linked` were reused from the AOT build, whose assemblies are IL-stripped (`obj/Release/net11.0/wasm/for-publish/stripped`), and `bin/worker/dotnet/managed/Counter.bin` was byte-identical to the stripped file (the `cfw-report` gzip 1379.8 against 1386.0 gave it away). The stamp cannot notice: it is computed over what was staged. Locally the same bundle fails under `cf dev` (`NIY ... <Module>:.cctor`, host answer 500 `runtime-dead`); after deleting `bin/Release/net11.0/publish` and `obj/Release/net11.0/{wasm,linked}` the publish gives gzip 1386.0 and `/do-first` answers 200.
- **Reproduction (deployed, 2 attempts as allowed, plus one confirmation of the fix):** `0h00hh2b` (JIT publish after an AOT publish) and `0h00nm4d` (a plain JIT publish over the stale state): both 503 / 1102 from the readiness loop on, `exceededMemory`, the same Mono messages; `0h00ykaj` (the clean-publish fix after AOT then JIT): n=10 valid, all answered 200. All torn down and verified gone.
- **Consequence for the product (a fix-now candidate, not made: this round is measurement and harness only).** A user who publishes with `CloudflareAot=true` and then without (or the reverse) deploys a Worker that cannot start, and the stamp, the size gate and the startup gate (the failure is at the first request) do not catch it. The SDK should key its publish intermediates on the AOT mode: record the mode in `obj` and delete the wasm publish intermediates (`wasm`, `linked`, the `publish` folder) when it changes, or hash the staged assemblies against the build's own output. The earlier measurements are not affected: the AOT numbers come from a fresh AOT publish (aot true in the stamp, 11 MB), and the baseline that passed had been recompiled by the `CfwPerfNoSql` define change.
- **Todo `0gzrxglb` (PUT and complete answered 500): platform.** The Worker's logs hold 12 invocations, all outcome `ok`, statuses 404, 204, 200 x5, 201 x4, 400; none is a 500, there is no error event and no exception: the two 500 answers never reached the Worker. (Later runs saw the edge answer 522 and 500 `error code: 1104` while a new custom domain was still propagating.) **Todo `0gzrul8n` (DELETE 403): platform / Access:** 13 invocations, all `ok` (200, 201 x4, 400), no 403 from the Worker.
- **Harness:** the e2e publish removes the stale publish intermediates; `perf` and `counter` record the failure identity of every non-200 answer (status, `x-cfw-reason`, `retry-after`, `server`, `cf-ray`, problem+json or not, body excerpt) in the result file and the log; `perf` fails the leg at once when the readiness loop never gets a 200, with the identity and the Worker's error events from Workers Logs; unit test for `failureIdentity`.

## IMP-77 fix: AOT/interpreter isolation and the CFW2017 guard

- **Process note.** The result files of the failed Counter baseline run (`0gzythsk`) and of the debug run `0gzzsd0n` were deleted by me earlier (untracked, so not recoverable); the identity of the 503 was rebuilt from Workers Logs. **Failed runs' result files are kept from now on and marked failed in the file or here.** `perf-dec-repro1-0h00hh2b.json` and `perf-dec-repro2-0h00nm4d.json` are failed runs (readiness 503, error 1102) and stay as evidence; `perf-dec-confirm-0h00ykaj.json` is the passing control.
- **Fix** (see IMP-77): mode marker plus removal of the stale publish intermediates; `CFW2017` at staging; tests MT-AOT-SWITCH and MT-IL-GUARD; the e2e workaround removed.
- **What the stripped assemblies are:** the AOT build zeroes the IL of AOT-compiled methods in place and keeps the headers (a method body with code size 0); the file size is unchanged, which is why the raw size, the stamp and the size gate did not notice. 60 to 90 % of the method bodies of the AOT bundle's assemblies are empty (CoreLib 66 %), none of the interpreter's. `extern` methods without a body (RVA 0: 8 in the Counter, 1 in CoreLib) are normal and not counted.
- **Verified:** negative control (isolation disabled, repacked): AOT then interpreter fails with `CFW2017` naming `Cloudflare.Workers.bin` and `Switcher.Worker.bin`; with the fix the four-step sequence passes and every bundle starts under `cf dev`. Full `node eng/ci.mjs` green (10.6 min; CI-4 includes MT-AOT-SWITCH).

## User decision: budgets at 50 % of the documented Cloudflare limits (IMP-78)

Applied in the final-gate round, before the final redeploy. Startup 500 ms (one gate, JIT and AOT), cold CPU 15 s, `blockConcurrencyWhile`/DO start 15 s, upload 32 MiB (AOT included), memory high-water 64 MB (read as 64 MiB), cron/queue/alarm wall 7.5 min, no HTTP/DO wall gate (reported only). Code: `eng/lib/budgets.mjs` (shared constants and the informational S2 `reference` figures), e2e `startupGate` (one gate of 500 ms), PT-COLD hello/DO/chain budgets (CPU only; wall reported with the old figure as `reference`), `CloudflareSizeBudgetKB` default 32768 and the per-sample overrides removed, the fixtures that set 6144, `CFW2002` as the deploy-time startup gate (`cfw-startup.mjs`, template `postdeploy`), the memory gate step in CI-3. Tests that asserted old values were changed: e2e startup gate, `DefaultsTests` (default 32768), the AOT-switch publishes (no budget override needed). The earlier PT-COLD/DO/chain tables in this log keep their original comparison against the S2-derived budgets as history; against the new budgets every run of every leg is far inside the 15 s CPU gate.

## Correction of the IMP-76 chain wall figures

The question was whether "Counter JIT chain wall p95 810" was the chain's wall or the DO's. It was neither measured separately: the perf runs use `/do-first`, one request whose Worker wall covers the cold Worker and its one cold DO, so the "DO" and "chain" rows share one Worker-wall series (the table printed it twice). The real chain wall comes from the PT-COLD-CHAIN route of the final verification (`0gztygix`, JIT Counter, n=36): Worker wall p50 589 / **p95 811.75** / max 894 ms (the DO route `0gzsgdfu`, n=34: 565.5 / 832.4 / 960). The two agree within noise. IMP-76 now carries the correction; the AOT rows (`0gzxw5hm`: DO wall p95 846.2, chain wall p95 855.3) came from the real routes and stand. Under IMP-78 there is no wall gate for HTTP and DO, so these are reported figures only.

## Final gate round: stories US-RT-01, 03, 06, 09, follow-ups on `2fd0a45`, redeploy

- **Commits:** `9bce4ce` (CFW2017 fail-closed, AOT manifest, `--no-build` hook, trailing-separator test), `ae862ea` (CFW2010, MT/WT-NODECOMPAT, WT-STARTUP, hook routes), `e75c1ba` (budgets, user decision IMP-78, CFW2002), `184a565` (CFW2012, MT-AOT-HINT), `3e3f3de` (WT-DEAD-RUNTIME, CT-HANDLES, memory gate, IMP-76 correction).
- **Follow-ups (a)-(c):** `dotnet publish --no-build` after a mode switch: the hook did not run (`_CheckForInvalidConfigurationAndPlatform` is not in the no-build chain) and the publish failed with CFW2017; it now also hangs on `PrepareForPublish` and publishes the right kind (test: both directions, bundle starts under `cf dev`). The inside-the-project test compares with a trailing separator (`proj-out` is not `proj`; MT-AOT-SWITCH has a sibling-folder test; I did not re-run the old code to see it fail). CFW2017 fails closed (absent expected assembly, non-PE file, empty or foreign AOT manifest).
- **Memory (linear wasm memory, cf dev, one shared isolate per project; gate 64 MiB):** PT-HEAP hello 32 MiB, Orders class (HTTP + D1 + large results) 32, a Durable Object activation (Counter, 20 objects) 32; PT-MEM hello 100 concurrent x 10 000 requests 32 MiB (2632 requests/s, 0 failures, 0 handles left), the 1 MiB workflow step output (padKb 1000; the platform caps a step result at 1 MiB, 1024 KiB failed with "larger than 1 MiB") **55.4 MiB**, stable over 20 runs. Nothing above 64 MiB: no finding.
- **CT-HANDLES (N=300 per kind):** fetch, queue, cron, workflow step runs return to 0 live handles; DO RPC and DO fetch hold a constant 14 for 7 live objects (two per live object, released when the object is evicted), flat across N.
- **WT-DEAD-RUNTIME:** poisoned Worker fetch: 500 problem+json `runtime-dead`, recycle forced, later requests 500 fast; DO: 500 (the Worker's mapping drops the reason), runtime dead and recycled; suspect: 503 with `Retry-After: 1`, cleared by the hook then 200; failed start: 500, `startError` set, state dead, next request 200 and `startError` null. Dead has no Retry-After (it is 500 by DEC-68, only 503s carry it).
- **Redeploy on the final tree:** hello `0h056q9a` (stamp `dc7fd7e2000f2086`, startup 28 ms against the 500 ms gate, upload 2871.5 KiB against 32 MiB, PT-COLD hello n=10 CPU p50 97.5 / p95 187.8 / max 213 ms against 15 s, wall reported 98.5 / 189.4 / 215, bursts 0 failures) and Todo `0h05egry` (stamp `9e050d845d8bce59`, startup 14 ms, upload 3582 KiB, all smoke checks and the tail pass). Both torn down and verified gone by name; `e2e reap --older-than-hours 0` (dry run): 0 resources of 0 workers, 0 apps, 0 policies, 0 domains with the prefix. Full `node eng/ci.mjs` green before the redeploy (14.2 min).

## US-RT-06 gap closure (IMP-80): deployed memory, managed heap, CT-HANDLES at scale, Workflow dead runtime

**Commits:** `8ed9d8f` (managed heap probe, configurable CT-HANDLES, Workflow dead-runtime test), `01ff95c` (deployed memory scenario) and the commit with this entry. Full `node eng/ci.mjs` green (15.3 min before the last e2e-only changes, again at the end). Evidence copies in `docs/dev/evidence/us-rt-06-gap-closure/`.

### 1. Deployed memory (GraphQL Analytics API)
- **Introspection (2026-11-27).** `AccountWorkersInvocationsAdaptiveQuantiles` has `memoryUsageBytesP25/P50/P75/P90/P95/P99/P999` (and cpuTime, duration, gcTimeUs, startupCpuTimeUs, requestDuration, responseBodySize quantiles). `AccountWorkersInvocationsAdaptiveDimensions`: `cacheStatus, coloCode, date, datetime*, dispatchNamespaceName, environmentName, eventType, httpResponseStatus, isDispatcher, isPreview, previewSlug, scriptName, scriptTag, scriptVersion, status, usageModel`. `AccountDurableObjectsInvocationsAdaptiveGroupsDimensions`: `coloCode, date, datetime*, environmentName, isPreview, name, namespaceId, objectId, previewSlug, scriptName, scriptVersion, status, type`; its quantiles have only `cpuTimeP999` and `wallTime*`: **no memory**. GraphQL answered with the harness token (no permission change needed).
- **Method.** `e2e memory` (`eng/e2e/scenarios/memory.mjs`, `lib/graphql.mjs`, `lib/memory-graphql.mjs`): normal builds under the harness names (Access first), load, a bounded read (5 minutes) by `scriptName` while the Worker exists, teardown, then a window read (up to 14 minutes). `e2e memory-read <result>` re-reads a finished cell. Gate: P999 of the worst group against 64 MiB.
- **Findings about the API:** lag of 5 to 15 minutes; a deleted script's rows carry `scriptName: __unknown__`; Counter DO invocations are absent from `workersInvocationsAdaptive` (only the Worker's `fetch`: 2,006 rows for 2,000 requests) and the DO dataset returned nothing for that run, so a DO's isolate memory cannot be read here. Workflow runs are `eventType: rpc`.

| Cell (run) | Invocations | P50 / P99 / P999 MiB (isolate memory) | Gate 64 MiB | exceededMemory |
| --- | ---: | --- | --- | ---: |
| hello, 5,000 sync + 25,000 async `/delay/1`, 100 concurrent (`0h09ywme`) | 29,607 | 43.2 / 49.0 / 50.2 | inside | 0 (0 failed requests) |
| Todo CRUD, 1,200 requests (`0h0aluxw`) | 1,220 | 40.6 / 48.0 / 48.1 | inside | 0 |
| Counter, Worker `fetch`, 2,000 increments on 50 objects (`0h0axzjv`) | 2,006 | 42.5 / 48.1 / 48.2 | inside | 0 |
| Counter DO invocations | not in the API | n/a | not measurable | n/a |
| Onboarding HTTP (`0h0b9pth`) | 81 | 39.5 / 40.0 / 40.0 | inside | 0 |
| **Onboarding workflow, ~1 MiB step output (`0h0b9pth`)** | 15 success + 5 clientDisconnected | **65.0 / 72.4 / 72.4** (disconnected: 56.8 / 72.4 / 72.4) | **FINDING: over** | 0 |

- **What isolate memory includes:** wasm linear memory. Deployed hello P50 43.2 MiB against the local 32.0 MiB linear memory (+11.2 MiB: V8 heap, code, compiled module); workflow `rpc` P50 65.0 against 55.4 MiB local (+9.6), P99 72.4 (+17). The 64 MB gate, read as 64 MiB, is therefore exceeded by the workflow with a ~1 MiB step output (as the local 55.4 MiB figure suggested once the isolate overhead is added). **The gate is not raised.** The cell is the Onboarding workflow (the sample with the padding hook); Orders' workflow has no 1 MiB step.
- Hello's 25,000 async requests produced 0 failures deployed (the `cf dev` volume problem below did not show).
- All five cells torn down and verified by name; `e2e reap --older-than-hours 0` dry run: 0 resources; no process left. Result files: `memory-hello-0h09ywme.json` (+ `memory-late-hello-0h09ywme.json`, the late read of a first run whose 10-minute read came back empty), `memory-todo-0h0aluxw.json`, `todo-0h0aluxw.json`, `memory-counter-0h0axzjv.json`, `memory-onboarding-1mib-step-0h0b9pth.json`.

### 2. Managed heap beside linear memory (local)
| Profile | Linear MiB | Managed total MiB | Live after GC MiB | GC heap / fragmented / committed MiB | Managed of linear |
| --- | ---: | ---: | ---: | --- | ---: |
| PT-HEAP hello | 32 | 2.0 | 2.0 | 0.7 / 0.6 / 0.0 | 6.3 % |
| PT-HEAP Orders class | 32 | 2.2 | 2.1 | 0.7 / 0.5 / 0.2 | 6.9 % |
| PT-HEAP DO (20 objects) | 32 | 2.1 | 2.1 | 0.7 / 0.6 / 0.1 | 6.4 % |
| PT-MEM hello 100 x 10k | 32 | 2.0 | 2.0 | 0.7 / 0.6 / 0.1 | 6.4 % |
| PT-MEM 1 MiB step output | 55.4 | 9.9 | 2.1 | 0.7 / 0.7 / 0.1 | 17.9 % |
`GC.GetGCMemoryInfo` reports zeros until a collection has run on Mono wasm, so the GC figures are read after `GC.Collect()`. The probe is `host-test/MemoryProbe.cs`, added to a Worker only by `CloudflareTestHooks=true` (never deployed, CFW2014); the memory gate asserts the figure is present and not above linear memory.

### 3. CT-HANDLES at scale
`CFW_HANDLES_N` (CI default 300), `CFW_HANDLES_KINDS`, `CFW_HANDLES_WIDTH`; caps scale with N. **100,000 requests of the synchronous Worker fetch: handles 0 -> 0 -> 0, 48 s.** Async kinds, each alone in a fresh isolate: Jobs fetch 10,000 (19 s), queue 10,000 (29 s), cron 10,000 (31 s), DO fetch 5,000 (10 s), DO RPC 5,000 (10 s), workflow 1,000 runs: handles flat (DO kinds constant at 14 for 7 objects). **Beyond that, `cf dev` fails:** after about 12,000 to 24,000 async invocations in one isolate (DO RPC 9,000 fails) requests answer 500 `Cannot perform I/O on behalf of a different request ... (I/O type: ReadableStreamSource)`, from miniflare's `entry.worker.js:5506` (`service.fetch`), then the isolate keeps failing for most requests (Jobs) or fails once (Hello). Controls: a plain JS Worker (async, with `waitUntil`) 320,955 requests with no failure; the synchronous .NET handler 154,401 in 60 s; deployed hello 25,000 async requests, 0 failures. **Cause not found; not fixed.** Suspect: state the host leaves for each async `run()` (the linger `waitUntil`, the scheduler hook). Reproduction: `CFW_HANDLES_N=100000 CFW_HANDLES_KINDS=fetch node --test tests/Workerd.IntegrationTests/handles.test.mjs` (the first 5xx identity is written to `artifacts/handles-first-5xx.txt`).

### 4(c). Workflow dead runtime
As built (test `WT-DEAD-RUNTIME: Workflow`, hook `poison?entry=step`): the runtime dies inside a step body callback; the callback's `run()` throws `CFW:runtime-dead`; the platform retries the step, 5 attempts (10 log lines, bounded, settled); every retry fails fast; no step completes; the Worker entry of the isolate answers 500 `runtime-dead` (a new instance cannot be created). **The isolate recycle is not forced from the callback** (`recycled` stays false: `needRecycle` is set but there is no ExecutionContext to `waitUntil` on); it is forced by the next failing Worker request. A retried step succeeding on a fresh runtime, and the instance state, are **not observable under `cf dev`**: one isolate serves the project and is never replaced, and a dead Worker cannot be asked for the instance status, so the cf dev log is the evidence. Open question for the user: force the recycle from the workflow's own run context as well.

