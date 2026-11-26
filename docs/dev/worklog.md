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
