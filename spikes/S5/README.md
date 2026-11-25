# Spike S5: `cf` + Wrangler bundling of a .NET Worker

Result and analysis: `specs/spike-s5-result.md`. Raw evidence: `results/` (see `results/README.md`). All commands run from `spikes/S5`.

## Prerequisites (fresh clone)

1. **S1 publish output.** `scripts/build.mjs` snapshots `spikes/S1/dotnet/bin/Release/net11.0/publish` into `out/s1-publish` and runs **S1's** `scripts/stage.mjs` with cwd `spikes/S5`. Build S1 first (`cd ../S1 && npm run build`, or `dotnet publish dotnet/HelloWorker.csproj -c Release`). Needs .NET 11 SDK with the `wasm-tools` workload.
2. **Install.** `cd .. && npm install` (the repo-level `.npmrc` sets the linked install strategy). `S5` must be in the workspaces list of `spikes/package.json`; until the shared owner adds it, create the links by hand (they are git-ignored):
   ```sh
   mkdir -p node_modules/@cfnet node_modules/.bin
   ln -sfn ../../S1/node_modules/cf node_modules/cf
   ln -sfn "$(readlink ../S1/node_modules/wrangler)" node_modules/wrangler
   ln -sfn ../../../shared node_modules/@cfnet/spikes-shared
   for p in cf:../cf/bin/cf cf-wrangler:../wrangler/bin/cf-wrangler.js cfw-scan:../@cfnet/spikes-shared/cli/cfw-scan.mjs \
            cloudflare:../cf/bin/cf spike:../@cfnet/spikes-shared/cli/spike.mjs wrangler:../wrangler/bin/wrangler.js; do
     ln -sfn "${p#*:}" "node_modules/.bin/${p%%:*}"; done
   ```
3. **S2's `spikes/shared/lib/measure.mjs`** (`resolveHost`), imported by `scripts/pump-matrix.mjs` and `scripts/events.mjs`. It is not part of this spike.
4. Repo-root `.env` with the Cloudflare credentials and `CLOUDFLARE_DOMAIN` (the harness loads it; scripts here never read it) and the service token `cfnet-spikes` (the harness creates it).

## Switches

| Variable / flag | Meaning |
|---|---|
| `S5_PROFILE=full\|lean` | full: DO + Queue + Workflow + cron; lean: fetch only (`cloudflare.dotnet.ts`) |
| `S5_DO_STEP=created\|renamed\|deleted` | DO lifecycle step (also pass `--do-step` to `build.mjs`, which generates the DO class) |
| `S5_PUMP=on\|off\|strict` | DEC-65 timer pump; `off` still awaits a DO write after the C# call (masks the hang when deployed), `strict` does not |
| `SPIKE_WORKER=cfnet-s5-<variant>` | deploy a variant under its own name (harness) |
| `node scripts/build.mjs --extras N --do-step X` | stage S1 output; add N real BCL assemblies as `managed/bcl/*.bin` |

## Experiments

```sh
node scripts/build.mjs                                   # stage; required before every cf command
npx cf build && node scripts/capture-config.mjs <label>  # generated config + module table -> results/generated-config-<label>.json
npx cf dev -- --port 8799 --test-scheduled               # local; /cdn-cgi/handler/scheduled triggers cron

# entry kinds and timer pump (local starts its own cf dev per kind)
node scripts/pump-matrix.mjs --local --pump on|off|strict --out results/pump-local-<mode>.json
S5_PUMP=strict npx spike deploy                          # deploy (harness: Access first)
node scripts/pump-matrix.mjs --url "$(npx spike url)" --pump strict --kinds fetch,queue --out results/pump-deployed-strict.json

# concurrency wedge (local only)
node scripts/wedge-repro.mjs --out results/wedge-local.json

# DO lifecycle, step by step (deploys; see results/do-sequence-*.log)
node scripts/do-sequence.mjs

# many modules (variant worker, fetch only)
SPIKE_WORKER=cfnet-s5-many S5_PROFILE=lean node scripts/build.mjs --extras 50
SPIKE_WORKER=cfnet-s5-many S5_PROFILE=lean scripts/deploy-timed.sh out/deploy-many-50.log

# startup_time_ms
npx cf workers versions get latest --worker cfnet-s5     # JSON with startup_time_ms
node scripts/events.mjs cfnet-s5 30                      # Workers Logs CPU/wall per invocation

# teardown (harness does Worker + Access + domain; Queues/Workflows/consumers are by hand: result doc §12)
node scripts/teardown-evidence.mjs
```
