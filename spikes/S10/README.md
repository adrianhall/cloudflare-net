# Spike S10: concurrent async .NET invocations on one isolate

Result and analysis: `specs/spike-s10-result.md`. Raw evidence: `results/` (see `results/README.md`). All commands run from `spikes/S10`.

## The three headings (spike rule)

- **What the spike builds:** a variant of the S1 host shim (`worker/host.mjs`) with selectable host-level fixes for overlapping async .NET calls, a Worker + Durable Object entry (`worker/index.mjs`), and a concurrency harness (`scripts/`). It runs under `cf dev` and deployed.
- **What it shows:** why concurrent async C# invocations fail on one isolate, which host-level fix makes them correct, what each fix costs in latency and throughput, and whether Workers and Durable Objects need the same fix.
- **Why it is needed:** Workers send concurrent requests to one isolate and DOs interleave requests at awaits. S5 found K−1 of K overlapping async requests fail. Docs and code review cannot answer this.

## Prerequisites

1. S1's publish output (`../S1/dotnet/bin/Release/net11.0/publish`); `node scripts/build.mjs` snapshots it to `out/s1-publish` and runs **S1's** `scripts/stage.mjs` with cwd `spikes/S10`. The C# is S1's (`Interop.GreetAsync`, `Hello.Greet`); S10 adds no managed code.
2. `node_modules`: `S10` is not in the `spikes/package.json` workspaces list (not mine to edit), so `spikes/S10/node_modules` is a hand-made, git-ignored set of symlinks, the same recipe as S5 (`cf` and `wrangler` point at the S1 / `spikes/node_modules/.store` entries, `@cfnet/spikes-shared` at `../../../shared`, `.bin/*` as in `spikes/S5/README.md`).
3. S2's `spikes/shared/lib/measure.mjs` (`summarize`, `resolveHost`).
4. Repo-root `.env` (never read by anything here except the shared harness) and the `cfnet-spikes` service token.

## Modes (`MODE` text binding, set by `S10_MODE`)

| Mode | What it is |
|---|---|
| `pump` | baseline: DEC-65 pump only |
| `mutex` | one async managed call per isolate; waiters woken by resolving a promise (**fails**: cross-request wake-up) |
| `mutexpoll` | as `mutex`, waiters poll with `setTimeout(1)` in their own request (passes locally, **wedges deployed**) |
| `mutexlinger` | `mutexpoll` + idle-aware pump (linger until no Mono background job is pending). **The fix that works.** |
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
scripts/run-local-all.sh, run-local-rest.sh, run-local-wedge.sh, run-deployed-all.sh   # the batches that produced results/ (see the result doc, deviations)
scripts/deploy-mode.sh <mode>                            # SPIKE_WORKER=cfnet-s10-<mode> via the shared harness, from a throwaway copy in out/
node scripts/matrix.mjs --url "$(cd out/deploy-<mode> && SPIKE_WORKER=cfnet-s10-<mode> npx spike url)" --mode <mode>
(cd out/deploy-<mode> && SPIKE_WORKER=cfnet-s10-<mode> npx spike teardown)       # verifies by name; saved as results/teardown-<mode>.log
```

Local ports: 8810 (this spike only). The scripts only ever kill the process group they started and the listener on their own port.
