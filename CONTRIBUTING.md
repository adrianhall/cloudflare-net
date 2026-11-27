# Contributing

Work on Cloudflare Workers for .NET happens on one machine (macOS is the verified platform). The spec is in [specs/02-specification.md](specs/02-specification.md);
implementation decisions and deviations are in [docs/dev/decisions-log.md](docs/dev/decisions-log.md), progress in [docs/dev/worklog.md](docs/dev/worklog.md).

## Prerequisites

.NET SDK 11.0.100 (pinned by `global.json`) with the `wasm-tools` workload (`dotnet workload install wasm-tools`), Node.js 26 (the packaging tools
and the workerd tests are Node), and per-project `npm install` for `cf` and Wrangler (`samples/HelloWorker` has a `package.json`).

## Layout

`src/Cloudflare.Workers.Sdk` (MSBuild SDK: `Sdk/`, `build/`, Node `tools/`, `host/`), `src/Cloudflare.Workers` (runtime library),
`src/Cloudflare.Workers.Generators` (source generators), `samples/`, `tests/`, `eng/` (CI and packing scripts), `spikes/` (frozen evidence, untouched).

## The edit → repack → consume loop

Samples and test fixtures get the SDK and the library from the local NuGet feed `artifacts/packages` (declared in `nuget.config`), and the SDK version
is pinned in `global.json` (`msbuild-sdks`). NuGet caches a restored package by version, so an edited SDK would normally need the cache cleared by hand.
This repo avoids that:

1. `nuget.config` points `globalPackagesFolder` at `artifacts/nuget-cache` (repo-local, git-ignored), never at `~/.nuget/packages`.
2. `node eng/pack.mjs` packs `Cloudflare.Workers.Generators`, `Cloudflare.Workers`, `Cloudflare.Workers.Testing` and `Cloudflare.Workers.Sdk` into `artifacts/packages` and deletes
   only the `cloudflare.workers*` folders from that repo-local cache. `Directory.Build.rsp` turns MSBuild node reuse and the shared compiler server off for every build in this repo, so no lingering process caches the old SDK; nothing machine-wide (`dotnet build-server shutdown`) is ever needed or run, because other people's builds share the machine.
3. The next `dotnet build`/`dotnet publish` of a sample restores the fresh bits.

So after changing anything under `src/`: `node eng/pack.mjs`, then build the sample. The version (`0.1.0-dev.1`) is one value in `Directory.Build.props`;
`global.json` must carry the same value (`eng/pack.mjs` checks). Bump both when you want a new version; you never have to for the edit loop.

## Running the tests

`node eng/ci.mjs` runs everything with a hard timeout per step:

| Stage | What | Needs |
| --- | --- | --- |
| CI-0 | `node --check` of every script; warnings-as-errors build of `src/*` | .NET, Node |
| CI-1 | `Cloudflare.Workers.Tests` (UT-HTTP-ROUTE, UT-HTTP-MSG, CT-FRAME, UT-FETCH), `Cloudflare.Workers.Generators.Tests` (GT-HANDLER snapshots) | .NET |
| CI-2 | `node eng/pack.mjs`, then `Sdk.IntegrationTests` (MT-SDK-BUILD, -DEFAULTS, -PUBLISH, -GUARDS, MT-LOADER-PATCH, MT-SIZE-GATE, MT-CONFIG-VERIFY); each test publishes real fixtures | .NET, Node, wasm-tools |
| CI-3 | publish `samples/HelloWorker`, then `tests/Workerd.IntegrationTests` under `cf dev` on a random port (WT-QUICKSTART, WT-ASYNC-SEQ, WT-ASYNC-PAR, WT-NOCODEGEN) | the above, `npm install` in the sample |
| CI-4 | the template pack: `tests/Templates.Tests` (TT-PROJECT, TT-ITEMS, TT-VSCODE, TT-AOT, WT-QUICKSTART); needs network for nuget and npm |

`node eng/ci.mjs --stage CI-1,CI-2` runs a subset; `node eng/test.mjs --layer unit|generator|sdk|workerd|tools|static` runs one layer. `CFW_BURSTS` (default 50)
sets the bursts per cell of WT-ASYNC-PAR. Generator snapshots are updated with `CFW_UPDATE_SNAPSHOTS=1 dotnet test` in the generator test project; review the diff.

Rules for tests that start processes: every external process has a hard timeout; on timeout the whole process tree **you started** is killed **by PID**
(`eng/lib/proc.mjs`, `ProcessRunner.cs`). Groups started with `startProcess` register themselves (`CFW_PGID_FILE`) and `eng/ci.mjs` kills every registered group when a step ends or times out. Never kill by process name (`pkill workerd` hits other people's work), and never leave `cf dev`, `workerd` or `node` running.

## Changing the loader patch set

`src/Cloudflare.Workers.Sdk/tools/patches.mjs` is the single definition (spec §6.1 rule 2); the exact match counts per tested runtime version are in
`tools/data/tested-runtimes.json`, the reviewed `cfw-scan` allow list in `tools/data/scan-allow.<version>.json`. A new .NET servicing or preview release is
tried with the canary: publish `samples/HelloWorker` with `-p:CloudflareAllowUntestedRuntime=true`, read the counts, add a row and run CI-3.
