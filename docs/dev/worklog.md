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
