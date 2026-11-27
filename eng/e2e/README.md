# eng/e2e: deploy harness for the Cloudflare test account

Port of `spikes/shared` (spec §20.2: "port `spikes/shared` to `eng/e2e/`"), reorganised around **runs**. It deploys the sample Workers to the test
account **behind Cloudflare Access** (DEC-63), measures them, and tears everything down again, verifying by exact name.

## Rules this harness keeps

- Every resource name derives from the run id: Worker `cfw-e2e-<runid>-hello` on the custom domain `<worker>.<CLOUDFLARE_DOMAIN>` (`workersDev: false`,
  `previewUrls: false`), Access application `<worker>`, Access policy `<worker>-service`. The run id is 8 characters of `[a-z0-9]` (base-36 seconds + 2 random).
- **Access first.** The application and policy are reconciled with `cf-access-policy` (from `@adrianhall/cloudflare-toolkit`) **before** `cf deploy`; without them
  the account's default Access app (deny all) answers error 1050 on a custom domain.
- **The shared service token `cfnet-spikes` is read, never created, rotated or deleted.** Its id/secret come from `spikes/.secrets/service-token.json`;
  the harness checks that exactly one such token exists in the account and that the stored id matches. The secret only goes into request headers from memory.
- **Run manifest** (`eng/e2e/runs/<runid>/manifest.json`, git-ignored): every resource is recorded as `planned` before it is created and `created` after, `deleted`
  after verification. Teardown touches only resources in the manifest whose names match `^cfw-e2e-[a-z0-9]{8}-[a-z0-9-]+$`; nothing else is ever deleted.
- **Teardown** (also in a `finally` after a failed leg): `cf workers delete <worker> --force`, a leftover custom domain of exactly that hostname if any, then
  `cf-access-policy remove`, then `verifyGone` by exact name from complete, paginated listings of Workers, Access apps, Access policies and Workers custom
  domains. It exits non-zero if anything remains. Credentials come from the repo-root dotenv file, loaded at run time and never printed.
- A build with the guarded test hooks (`CloudflareTestHooks=true`) is refused by `verify-stamp` (the template's `predeploy`), so it cannot be deployed.

## Commands

```sh
npm install --prefix eng/e2e                     # once: the toolkit (cf-access-policy) and cf
node eng/e2e/cli/e2e.mjs hello [--cold-runs 10] [--bursts 50]   # the P1 deployed hello leg (below); always tears down
node eng/e2e/cli/e2e.mjs teardown <runid>        # tear down one run from its manifest and verify; exit 1 if anything remains
node eng/e2e/cli/e2e.mjs verify <runid>          # read-only listing check
node eng/e2e/cli/e2e.mjs list                    # run manifests on this machine
node eng/e2e/cli/e2e.mjs reap [--older-than-hours 24] [--delete]   # orphan reaper: DRY RUN unless --delete; only owned-pattern names older than N hours
npm test --prefix eng/e2e                        # unit tests (no credentials needed)
```

## The hello leg (ET-QUICKSTART-style, spec §14.9, §20.2 P1 exit)

1. `dotnet publish` of `samples/HelloWorker` (production build, no test hooks).
2. **Wrangler-bundle scan:** `cf build`, then `cfw-scan .cloudflare/output --runtime 11.0.0` (the scan inside `dotnet publish` cannot see the bundle); 0 unreviewed findings required.
3. `npm run predeploy` (build stamp check).
4. Access application + policy, then `cf deploy` (the sample's `cloudflare.config.ts` reads `CFW_WORKER_NAME` and `CFW_WORKER_HOST`).
5. **Startup gate:** `startup_time_ms` from `cf workers versions get latest --worker <name>` (and the `Worker Startup Time` line), one gate of 500 ms for JIT and AOT (IMP-78, a user decision; `eng/lib/budgets.mjs`). The earlier S2-derived 60 / 120 ms (JIT) and 110 / 200 ms (AOT) are reference figures only, not gates.
6. **Smoke through Access:** unauthenticated is stopped by our Access app (302 or 403); with the service token `/hello/Ada`, `/delay/50` and the fetch route answer correctly.
7. **PT-COLD (hello):** >= 10 fresh-version cold first requests (a new version per run, `x-isolate-request: 1` proves a fresh isolate), CPU and wall time from the Workers Logs
   telemetry API (events appear 10-40 s late: polled; matched by `rid` and checked against `scriptVersion`), compared with the budget CPU <= 520 / wall <= 600 ms.
   **Single vantage:** one client (this Mac); the spec asks for >= 2 regions, which cannot be produced from here (S2 used placement hints for IAD; not reproduced).
8. **Deployed WT-ASYNC-PAR smoke:** K = 8 and 16, 50 simultaneous bursts of `/delay/50`: 0 failures, co-location from `x-isolate`, start orders consecutive within an isolate.
9. Teardown and verification; sanitised results are written to `eng/e2e/results/p1-hello-<runid>.json` (tracked as evidence).

## Layout

`cli/e2e.mjs` commands, `lib/` (env, Cloudflare API client with paginated listing, service token, Access reconciliation, run manifest, teardown, verification and reaper,
pinned-address HTTPS client, deploy steps, measurement helpers), `scenarios/` (hello leg, PT-COLD, deployed burst), `test/` (unit tests), `results/` (evidence), `runs/` (local manifests).
