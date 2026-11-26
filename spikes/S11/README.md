# S11: loader-patch fragility across runtime versions

Local, dry-run harness: applies S1's DEC-64 loader patch set (`../S1/scripts/patches.mjs`: P1–P6, diagnostics P7/P8, audit P9, and the B1 boot-config step), S10's scheduler-hook assertions A1–A9 (parsed from `../S10/scripts/assert-runtime.mjs`, read-only) and the `cfw-scan` allow-list counts (`../shared/cli/cfw-scan.mjs`, `../S1/cfw-scan.allow.json`) to the browser-wasm runtime-pack JS of every .NET version available locally, and reports expected vs actual match counts per patch, file and version. Result: `specs/spike-s11-result.md`.

No deploys, no cloud commands, no downloads. Packs are only read (`~/.nuget/packages/microsoft.netcore.app.runtime.mono.browser-wasm/*`, `/usr/local/share/dotnet/packs/*`); all work happens on copies under `out/` (git-ignored).

```sh
cd spikes/S11
node scripts/build-inputs.mjs        # publishes the tiny b1/ project per version (SDK 11 for all; net10 uses the cached 10.x packs)
node scripts/run.mjs                 # patches (original + adapted), B1, A1-A6, cfw-scan  -> results/targets.json
node scripts/diff-metrics.mjs        # how different are the JS files between versions -> results/diff-metrics.json
node scripts/verify-s1-refactor.mjs  # proves the S1 refactor is behaviour-preserving (pre-refactor vs current staging, 6 flag sets) -> results/s1-refactor-equivalence.json
node --test test/                    # capture lint + untested-version policy unit tests
# functional check (needs HelloWorker publishes under spikes/S1/dotnet/out, see below); restores S1's default staging afterwards
node scripts/functional-all.mjs      # stage + `cf dev` probe on a private port (8793) per version/patch set -> results/functional.json
```

Prerequisite for `functional-all.mjs` (build outputs, git-ignored):

```sh
cd spikes/S1
for v in 10.0.9 10.0.14; do d=net10-${v//./-}; dotnet publish dotnet/HelloWorker.csproj -c Release -o dotnet/out/$d "-p:BaseIntermediateOutputPath=$PWD/dotnet/obj-$d/" -p:S1Tfm=net10.0 -p:S1Runtime=$v; done
npm run build                         # the net11 publish under dotnet/bin/Release/net11.0/publish
```

(Remove `dotnet/bin/Release/net10.0` between the two net10 publishes: stale outputs there made the second one pick up 10.0.14 files.)

| File | Purpose |
|---|---|
| `scripts/lib.mjs` | target discovery (which pack files form a "target"), S10 assertion extraction, excerpts, path sanitising |
| `scripts/run.mjs` | the dry run and the console/JSON tables |
| `scripts/adapted.mjs` | the version-tolerant patch set: **exact counts per tested version**, post-conditions, the untested-version policy (`decide()`); usable by S1 as `S11_RUNTIME_VERSION=<ver> node scripts/stage.mjs --patches ../S11/scripts/adapted.mjs` |
| `scripts/lint.mjs` | capture lint: no hard-coded 1–2 character identifiers in a replacement (catches S1's original P2/P3 statically) |
| `scripts/assertions-adapted.mjs` | shape-tolerant A5/A6 (S10's originals are read-only: `spikes/S10/scripts/assert-runtime.mjs` lines 26 and 28; A7–A9 at 32–34 are used as written) |
| `scripts/verify-s1-refactor.mjs` | S1 refactor equivalence evidence |
| `scripts/build-inputs.mjs`, `b1/` | produce the SDK-generated bundler-friendly `dotnet.js` (B1 input) per version |
| `scripts/functional.mjs`, `functional-all.mjs`, `mixed-original-p2.mjs` | run staged workers in `cf dev` and prove the silent P2 break |
| `scripts/diff-metrics.mjs` | file-level differences between versions |
| `results/` | tracked JSON outputs (sanitised: `~`, `<repo>`) |
