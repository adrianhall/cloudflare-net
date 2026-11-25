# S5 results (sanitised raw evidence)

Domain is replaced by `<domain>`, the Access team name by `<team>`, 32-hex ids by `<id32>`. Run everything from `spikes/S5` (needs the linked install; `spikes/S5/node_modules` was created by hand as symlinks to the S1/S2 ones because `spikes/package.json` is not mine to edit, see `../../../specs/spike-s5-result.md` §2).

| File | Regenerate with |
|---|---|
| `generated-config-*.json` | `node scripts/build.mjs [--extras N] [--do-step created\|renamed\|deleted]` then `S5_...=... npx cf build` then `node scripts/capture-config.mjs <label>` (what `cf build` hands over: Build Output v1 `config.json`, `worker.config.json`, module table) |
| `migrate-*`, `wrangler.config.rules-probe.ts` | `cf migrate --force --no-install` in a throwaway Wrangler project (`out/migrate-probe`, input in `migrate-input.wrangler.jsonc`); the probe file is placed at `spikes/S5/wrangler.config.ts`, then `cf build`, then read `worker.config.json` |
| `pump-local-{on,off,strict}.json` | `node scripts/pump-matrix.mjs --local --pump on\|off\|strict --out results/pump-local-<mode>.json` |
| `pump-deployed-*.json` | deploy with `S5_PUMP=on\|off\|strict npx spike deploy` (`scripts/deploy-timed.sh`), then `node scripts/pump-matrix.mjs --url "$(npx spike url)" --pump <mode> --kinds ... --out ...` |
| `deploy-*.log` | `scripts/deploy-timed.sh <log>` (harness deploy, lines prefixed by elapsed seconds). 01 created; 02 pump off; 03/04 strict; 05 DO renamed; 06 renamed again; 07 DO deleted; 08 strict + cron; `deploy-many-*` = `cfnet-s5-many` (`S5_PROFILE=lean`) with 0 / 50 / 171 / 400 extra modules |
| `versions-create.log`, `deploy-dry-run.log`, `workers-check.log` | `cf workers versions create`, `cf deploy --dry-run`, `cf workers check --prebuilt` |
| `events-scheduled-queue-exceptions.json` | `node scripts/events.mjs cfnet-s5 12 --out ...` (Workers Logs events, filtered to scheduled/queue/non-ok) |
| `wedge-local.{log,json}` | `node scripts/wedge-repro.mjs --routes sync,async,invoke,js --out results/wedge-local.json` (local only; fresh `cf dev` per case; pump on and off; K=2,3) |
| `wedge-local-original-like.*`, `wedge-manual-on.log` | the closest re-creation of the first manual observation: `node scripts/wedge-repro.mjs --pump on --routes invoke --k 3 --warm hello --follow-ms 20 --client curl --test-scheduled --out results/wedge-local-original-like.json`, and `scripts/wedge-manual.sh 3 on` |
| `do-sequence-*.log`, `startup-versions-get.json` | `node scripts/do-sequence.mjs` (deploy created, counter to 3, deploy renamed, read 3 then 4, `cf workers versions get`, deploy deleted; every deploy through `spike deploy`) |
| `teardown-verify-cfnet-s5{,-many}.log`, `teardown-workflows-queues-do.log` | `node scripts/teardown-evidence.mjs` (read-only: `npx spike verify` for both Workers, `cf workflows list`, `cf queues list`, DO namespace API listing); `teardown-commands.log` records the manual cleanup commands (consumer, Workflow, Queues) |
| `cf-build-tree.txt` | `rm -rf .cloudflare/output && npx cf build`, then the `find` command in the file header |
| `deployed-cron-isolates.log` | transcribed from the session output (the Worker and its log no longer exist); says so in its header |
