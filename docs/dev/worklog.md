# Worklog

## 2026-11-26 — P1 (local part), start

- Scaffold: `global.json`, `Directory.Build.props`, `Directory.Packages.props`, `nuget.config` (local feed + repo-local package cache), `eng/pack.mjs`.
- Runtime core, generator, SDK props/targets ported from S3, Node tools `cfw-stage`, `cfw-config`, `verify-stamp`/`cfw-stamp`, host files.
- **First proof (DEC-71):** `node eng/pack.mjs`, `dotnet publish -c Release` of `samples/HelloWorker`, `cfw-stage` (all 17 patch/assertion counts matched on 11.0.0 first time), `cf dev -- --port 8799`: `/hello/Ada` → 200 `Hello, Ada!`, `/delay/20` → 200, `/nope` → 404 problem+json. Library `[JSExport]` survives trimming and `runMain()` + `[ModuleInitializer]` registration works. No leftover processes.
