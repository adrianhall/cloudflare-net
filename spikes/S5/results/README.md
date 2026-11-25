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
