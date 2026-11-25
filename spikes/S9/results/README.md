# S9 measurement results

Raw files cited by `specs/spike-s9-result.md`. Tracked on purpose: small and sanitised (repo paths become `<repo>`, home directory `~`, ANSI colours removed). Build output (`out/`, `dotnet/out/`, `dotnet/obj*/`, `worker/dotnet/`) stays untracked. No tokens, account ids or client secrets are in these files.

| Files | What | Regenerate (from `spikes/S9`) |
|---|---|---|
| `local-local-r1..r3.json` | local `cf dev` matrix, **one fresh isolate per case**, 3 runs: managed allocations per op, managed heap, linear memory, GC counts, process-tree RSS, local ms/op (**local CPU is noisy and not authoritative**) | `node scripts/build.mjs && for i in 1 2 3; do node scripts/local-bench.mjs --label local-r$i; done` |
| `local-step-n60.json` | same, step payload only, 60 operations per isolate (garbage-churn growth of linear memory) | `S9_LOCAL_N='{"step":60}' node scripts/local-bench.mjs --only p=step --label step-n60` |
| `deployed.json` | **platform CPU time** (Workers Logs `cpuTimeMs`) per case, 7 warm requests each, N operations per request, with the n=0 fixed cost and the empty-loop baseline | `SPIKE_WORKER=cfnet-s9 npx spike deploy` then `node scripts/deploy-bench.mjs --reps 7 --label deployed` then `SPIKE_WORKER=cfnet-s9 npx spike teardown` |
| `decode.json` | deployed platform CPU of `TextDecoder.decode` of the payload bytes (option (c)'s bytes → string step), 7 requests per payload | deploy as above, then `node scripts/decode-bench.mjs` |
| `size-<variant>.json` | per-file raw/gzip/brotli of the trimmed publish output for `none` (harness only), `a`, `b`, `c`, `d`, `all`; trim/AOT warning list (empty for all) | `node scripts/size-matrix.mjs [variant...]` |

Tables in the result document come from `node scripts/table.mjs`. Correctness (all strategies produce the JS-computed checksum and round-trip the JSON) is `GET /verify` on the local or deployed Worker.
