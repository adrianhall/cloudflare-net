# S9: JSON memory footprint

Benchmarks four JSON strategies on the Mono wasm runtime inside workerd: (a) STJ source-gen, (b) `Utf8JsonReader`/`Utf8JsonWriter`, (c) JS `JSON.parse`/`stringify` with typed handoff (plus opaque-bytes crossing), (d) a minimal custom reader/writer (`dotnet/MiniJson.cs`). Result: `specs/spike-s9-result.md`; raw data: `results/`.

Setup on a fresh clone: `cd spikes && npm install` (workspace install: S9 is listed in `spikes/package.json`, so `spikes/S9/node_modules` is created by npm), then `cd spikes/S9 && node scripts/build.mjs`.


The .NET project keeps S1's file name (`dotnet/HelloWorker.csproj`) because `scripts/build.mjs` runs S1's own build script (publish, stage, `cfw-scan`) with this directory as the working directory (`scripts/stage.mjs` forwards to S1's stager). Switches: `-p:S9Opt=all|none|a|b|c|d`.
