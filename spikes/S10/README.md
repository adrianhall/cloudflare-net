# Spike S10: concurrent async .NET invocations on one isolate

Result and analysis: `specs/spike-s10-result.md`. Raw evidence: `results/` (see `results/README.md`). All commands run from `spikes/S10`.

## The three headings (spike rule)

- **What the spike builds:** a variant of the S1 host shim (`worker/host.mjs`) with selectable host-level fixes for overlapping async .NET calls, a Worker + Durable Object entry (`worker/index.mjs`), and a concurrency harness (`scripts/`). It runs under `cf dev` and deployed.
- **What it shows:** why concurrent async C# invocations fail on one isolate, which host-level fix makes them correct, what each fix costs in latency and throughput, and whether Workers and Durable Objects need the same fix.
- **Why it is needed:** Workers send concurrent requests to one isolate and DOs interleave requests at awaits. S5 found K−1 of K overlapping async requests fail. Docs and code review cannot answer this.

## Prerequisites (fresh clone)

1. S1's publish output (`../S1/dotnet/bin/Release/net11.0/publish`); `node scripts/build.mjs` snapshots it to `out/s1-publish`, runs **S1's** `scripts/stage.mjs` with cwd `spikes/S10`, then `scripts/assert-runtime.mjs` (build-time assertions on the staged runtime, DEC-64 style: the scheduler hook layout; a mismatch fails the build). The C# is S1's (`Interop.GreetAsync`, `CallFetch`, `CallAsyncImport`, `Hello.Greet`); S10 adds no managed code.
2. **Install: `cd spikes && npm install`.** `S10` is in the `spikes/package.json` workspaces list, so `spikes/S10/node_modules` is created by the normal workspace install (`spikes/.npmrc` sets the linked strategy). The hand-made symlinks of the first round are gone.
3. S2's `spikes/shared/lib/measure.mjs` (`summarize`, `resolveHost`).
4. Repo-root `.env` (read only by the shared harness) and the `cfnet-spikes` service token.

## Modes (`MODE` text binding, set by `S10_MODE`)

| Mode | What it is |
|---|---|
| `pump` | baseline: DEC-65 pump only |
| `mutex` | one async managed call per isolate; waiters woken by resolving a promise (**fails**: cross-request wake-up) |
| `mutexpoll` | as `mutex`, waiters poll with `setTimeout(1)` in their own request (passes locally, **wedges deployed**) |
| `mutexlinger` | `mutexpoll` + idle-aware pump (linger until no Mono background job is pending). Works in the first round's tests; its lock is released by the holder's own request, so a cancelled holder would leave it held (observed on an intermediate `mutexfifo` build with the same release design; not re-run on `mutexlinger`): superseded by `mutexfifo` |
| **`mutexfifo`** | the hardened lock (review fix rounds 1-3): scheduler fallback (a refused Mono timeout becomes a fake entry fired from a live context; `SCHEDFB=0` records and rethrows), FIFO tickets, holder heartbeat, live-holder-safe orphan drain, lock/hold timeouts (503 + `X-CFW-Reason`), runtime-suspect fail-fast and isolate recycle, rescue of cancelled Mono timeouts, linger with pruning |
| `keepalive` | each in-flight request holds a poll timer, Mono untouched (**fails** with unequal delays) |
| `ctx` | Mono's timer/background slots re-implemented and driven from every in-flight request (mostly works, residual lost wake-ups) |
| `gate` | DO only: `blockConcurrencyWhile` around each call (**fails**) |

`S10_TRACE=1` (or `2`, per-step) makes the host record every Mono timer schedule/clear/fire with the owning request (`/trace`).

## Commands

```sh
node scripts/build.mjs                                   # stage; required once
node scripts/probe.mjs <mode> <k> async 200              # one burst with trace, local, port 8810
node scripts/rootcause.mjs                               # the three root-cause traces -> results/trace-*.txt
node scripts/matrix.mjs --local --mode <mode> [--ks 2,4,8,16 --bursts 50 --shapes equal,uneven,mixed --targets worker,do-rpc,do-fetch --throughput]
node scripts/wedge.mjs --local --mode <mode> --targets worker,do-rpc --reps 2    # deliberate wedge attempts
node scripts/summarize.mjs local|deployed                # tables + sanitised JSON copies into results/
node scripts/abort.mjs --local|--url ... --mode <mode>   # overlap-only, client-abort, stuck-holder scenarios
node scripts/xawait.mjs --local|--url ...                # why requests are cancelled: foreign vs local promise
node scripts/zombie.mjs                                  # orphan-drain test (a holder whose request context vanished)
node scripts/stall.mjs                                   # live-holder test: CPU stall + JS timer/fetch, re-entry counter, old vs new orphan rule
node scripts/do-share.mjs                                # two DO instances in one isolate (local)
node scripts/abort.mjs ... --scenarios init-abort        # abort of request 1 during cold init
node scripts/rootcause-keepalive-fail.mjs                # trace of a failing equal-delay keepalive run
node scripts/observe.mjs --url ... --poison              # long observation of a poisoned deployed Worker
node scripts/diag-abort.mjs --url ...                    # deployed abort diagnostic with the isolate's trace (needs TRACE=1)
node scripts/soak.mjs --local|--url ... --shape mixed|equal --bursts 1500   # round-3 C1 soak (K=16): lock stats, hold times, group sizes, incidents, pmset window
node scripts/c2.mjs --url ... --control a|b|c            # round-3 C2 controls (a: RECYCLE=0, b: forced recycle, c: full path); then c2-analyze.mjs and c2-telemetry.mjs
node scripts/stamp.mjs                                    # writes worker/build-info.generated.mjs (sha256 of host.mjs/index.mjs); rerun after any host change
node scripts/fallback-test.mjs --out results/fallback-test-local.json   # local deterministic test of the scheduler fallback (refusals, ExitStatus, rethrow, keepalive balance)
node scripts/c2-isolate-history.mjs <worker> <min> results/c2h-telemetry.json --out ...  # per-failure isolate history from Workers Logs
scripts/run-c1-final.sh, run-c1-final-extra.sh, run-c2-final.sh   # review-fix soaks and C2 re-run on the hardened build (soak.mjs also takes --abort-rate, --stuck-rate, --k)
node scripts/cold-check.mjs --url ...                    # cold-start probes after forced recycles
python3 scripts/patch-sched-fallback.py <dir>            # the C2 fix as a patch (already applied to worker/)
node scripts/stuck-deployed.mjs --url ... --attempts 10  # C2 reproduction: stuck holder on the deployed stateless Worker (deploy `mutexfifo` with S10_RECYCLE=1 first; see below)
scripts/run-local-all.sh, run-local-rest.sh, run-local-wedge.sh, run-deployed-all.sh, run-fix-local.sh, run-fix-local2.sh, run-fix-deployed.sh, run-stress.sh, run-fix2-deployed.sh   # the batches that produced results/ (see the result doc, deviations)
scripts/deploy-mode.sh <mode>                            # SPIKE_WORKER=cfnet-s10-<mode> via the shared harness, from a throwaway copy in out/
node scripts/matrix.mjs --url "$(cd out/deploy-<mode> && SPIKE_WORKER=cfnet-s10-<mode> npx spike url)" --mode <mode>
(cd out/deploy-<mode> && SPIKE_WORKER=cfnet-s10-<mode> npx spike teardown)       # verifies by name; saved as results/teardown-<mode>.log
```

Local ports: 8810 (this spike only). The scripts only ever kill the process group they started and the listener on their own port.

## Reproducing condition C2 (deployed stateless stuck holder)

```sh
cd spikes/S10 && node scripts/build.mjs
S10_RECYCLE=1 scripts/deploy-mode.sh mutexfifo            # (S10_OBS=1 also enables Workers Logs in the deployed copy; S10_SCHEDFB=0 diagnoses instead of falling back) harness deploy: Access app + policies first, then the Worker (RECYCLE on)
U="$(cd out/deploy-mutexfifo && SPIKE_WORKER=cfnet-s10-mutexfifo npx spike url)"
node scripts/stuck-deployed.mjs --url "$U" --attempts 10 --out out/stuck.json
(cd out/deploy-mutexfifo && SPIKE_WORKER=cfnet-s10-mutexfifo npx spike teardown)   # verifies by name
```
Each attempt sends a never-completing call (`/stuck`, client gives up at 1 s) and two normal calls with short lock/hold timeouts; co-location is proven only by a CFW 503 or `arrived >= 2` in an answer. `stuckStatus`/`stuckBody` in the output show what the stuck request itself returned (an `error code: 1102` there is a recycle bystander, see the result doc §10).
