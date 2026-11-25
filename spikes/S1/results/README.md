# S1 measurement results

Raw measurement files cited by `specs/spike-s1-result.md`. Tracked on purpose (small, sanitised: repo paths become `<repo>`, the home directory `~`, ANSI colours removed, long audit `calls` arrays trimmed). Build output (`out/`, `dotnet/out/`, `dotnet/obj*/`, `worker/dotnet/`) stays untracked.

| Files | What | Regenerate (from `spikes/S1`) |
|---|---|---|
| `probe-<variant>.json` | local `cf dev` pass for one variant: build/scan summary, upload size, `/`, `/_diag`, `/audit`, interop routes | `node scripts/probe.mjs <variant> [--publish]` |
| `size-<variant>.json` | per-file raw/gzip/brotli of a publish output, relink yes/no, build seconds | `node scripts/size-matrix.mjs [variant...]` |
| `bench-<variant>.json` | 4 local first-request init samples + 3 timed `cf deploy` runs on a throwaway Worker | `SPIKE_WORKER=cfnet-s1-var node scripts/bench.mjs <variant>` (Worker must exist: `SPIKE_WORKER=cfnet-s1-var npm run deploy`) |
| `leak-<label>.json` | handle-release samples every 10 k requests (+ pass/fail verdict) | `node scripts/leak-test.mjs --target local\|deployed --requests 100000 --dispose 0\|1 --label <label>`; re-evaluate: `node scripts/leak-test.mjs --evaluate results/leak-<label>.json` |

The chunk B probe files (`audit`, `nodecompat*`, `debug`, `eager`, `partial`) were produced before the chunk C source additions (`Extras.cs`, `Leak`); the numbers they cite in the document are unaffected. `leak-smoke` (a 2 000-request trial) is not kept. Nothing here contains tokens, account ids or client secrets (checked with grep before staging).
