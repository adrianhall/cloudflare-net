# S2 measurement results

Raw and digested files cited by `specs/spike-s2-result.md`. Tracked on purpose (small; contain Worker version ids, ray ids and Durable Object ids, no tokens or secrets). Build output stays untracked (`out/`, `worker/dotnet/`, `dotnet/obj*`).

Every `cold.mjs` file has `coldRuns` (one row per run), `summary` (p50/p95 per metric) and `runs` (every request with curl timings, the response body and the matched Workers Logs invocation events). `platform*` = Workers Logs (Cloudflare's side, integer ms); `external*` = curl on the laptop (includes WARP, Access, TLS). `node scripts/digest.mjs <file>` re-derives `coldRuns`/`summary` from `runs`.

| File | What | Regenerate (from `spikes/S2`, after `npm run build` and `spike deploy` once) |
|---|---|---|
| `hello-default[-b2].json` | (a) stateless Worker, fresh version per run, 12 runs per batch | `node scripts/cold.mjs hello --runs 12 [--label default-b2]` |
| `js-default[-b2].json` | control: same bundle, no .NET started | `node scripts/cold.mjs js --runs 12` |
| `do-rpc[-b2].json`, `do-fetch.json` | (b) DO activation (RPC / fetch), one deploy, fresh DO name per run, Worker warm | `node scripts/cold.mjs do --runs 12 --mode rpc\|fetch` |
| `dojs-default.json` | control: plain JS Durable Object, no .NET | `node scripts/cold.mjs dojs --runs 12` |
| `chain-rpc[-b2].json` | (c) Worker → DO, fresh version and fresh DO name per run | `node scripts/cold.mjs chain --runs 12 --mode rpc` |
| `do-hint-apac.json` | (b) with `locationHint: "apac"` (DO ran in KIX/NRT/HKG/SIN/ICN) | `node scripts/cold.mjs do --runs 10 --hint apac --label hint-apac` |
| `*-use.json` | second region: Worker deployed as `cfnet-s2-use` with Targeted Placement `aws:us-east-1` (ran in IAD/EWR) | `SPIKE_WORKER=cfnet-s2-use S2_PLACEMENT=aws:us-east-1 spike deploy --skip-smoke`, then the same `cold.mjs` commands with both variables exported |
| `pooled-*.json` | digest of two batches pooled (24 runs) | `node scripts/pool.mjs results/pooled-hello.json results/hello-default.json results/hello-default-b2.json` |
| `pump-worker-<none\|waituntil\|await>.json` | Worker `fetch` timer pump check (n sequential async C# requests) | `node scripts/cold.mjs wasync --runs 2 --wpump <kind> --n 6` |
| `pump-do-<kind>-<rpc\|fetch>[-sep].json` | DO timer pump check: 6 sequential async calls in one Worker request, or (`-sep`) each as its own HTTP request | `node scripts/cold.mjs pump --runs 2 --pump <kind> --mode rpc\|fetch [--sep]` |

`node scripts/table.mjs <file>` prints a per-run table. The Workers Logs query needs the repo `.env` token (it has the Observability read permission).
