# S2 — startup and cold start

Measures the first request of a stateless Worker (a), the first call to a never-used Durable Object (b) and a Worker → DO chain with both cold (c). Result: `specs/spike-s2-result.md`; raw data: `results/` (see `results/README.md`).

Worker: `worker/index.mjs` (routes `/hello`, `/js`, `/do`, `/dojs`, `/chain`, `/async`, `/pump`; DO classes `Counter` (starts its own .NET runtime inside `blockConcurrencyWhile`, C# `[JSExport]` counter in `dotnet/Counter.cs`) and `PlainCounter` (no .NET, control)). The S1 host shim (`host.mjs`, `prelude.mjs`) is staged next to it at build time and is git-ignored; the S1 build and stage scripts run unchanged with this directory as cwd (`dotnet/HelloWorker.csproj` is named like S1's because they publish that path; it links S1's `Program.cs`).

```sh
cd spikes && npm install                 # once (workspaces)
cd S2 && npm run build                   # dotnet publish + stage + cfw-scan (S1 scripts)
npx spike deploy                         # Access app + policies + Worker (smokePath /js); creates cfnet-s2
node scripts/cold.mjs hello --runs 12    # (a)  fresh version per run
node scripts/cold.mjs do --runs 12       # (b)  one deploy, fresh DO name per run
node scripts/cold.mjs chain --runs 12    # (c)  fresh version + fresh DO name per run
node scripts/cold.mjs js | dojs          # controls without .NET
node scripts/cold.mjs wasync --wpump none --runs 2 --n 5     # Worker needs the timer pump
node scripts/cold.mjs pump --pump none --mode rpc --sep      # DO does not
node scripts/table.mjs results/hello-default.json            # per-run table
node scripts/steady.mjs --label 1                            # isolate churn on a warm deployment (keep-alive vs new connections)
npx spike teardown && node scripts/verify-evidence.mjs        # complete, paginated read-only verification (also DO namespaces)
```

Second region: `SPIKE_WORKER=cfnet-s2-use S2_PLACEMENT=aws:us-east-1 npx spike deploy --skip-smoke`, then the same `cold.mjs` commands with both variables exported; tear down with `SPIKE_WORKER=cfnet-s2-use npx spike teardown`.

Keep requests strictly sequential per isolate: concurrent async requests on one isolate wedge the runtime (S5 finding); `cold.mjs` is sequential.
