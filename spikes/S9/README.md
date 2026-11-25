# S9: JSON memory footprint

Benchmarks four JSON strategies on the Mono wasm runtime inside workerd: (a) STJ source-gen, (b) `Utf8JsonReader`/`Utf8JsonWriter`, (c) JS `JSON.parse`/`stringify` with typed handoff (plus opaque-bytes crossing), (d) a minimal custom reader/writer (`dotnet/MiniJson.cs`). Result: `specs/spike-s9-result.md`; raw data: `results/`.

Setup note: `spikes/package.json` is owned by other sessions and lists no `S9` workspace, so `spikes/S9/node_modules` is a symlink to `../S1/node_modules` (same `cf`, `wrangler`, `spike`); it is excluded locally through `.git/info/exclude`. If S9 is added as a workspace, delete the symlink and run `npm install` in `spikes/`.

The .NET project keeps S1's file name (`dotnet/HelloWorker.csproj`) because `scripts/build.mjs` runs S1's own build script (publish, stage, `cfw-scan`) with this directory as the working directory (`scripts/stage.mjs` forwards to S1's stager). Switches: `-p:S9Opt=all|none|a|b|c|d`.
