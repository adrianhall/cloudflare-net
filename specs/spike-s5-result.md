# Spike S5 result: `cf` + Wrangler bundling

Spec: `02-specification.md` §12.5. Code: `spikes/S5/` (kept). Raw evidence: `spikes/S5/results/` (README lists the regenerating commands).

## 1. Summary / status

**S5 complete; all `cfnet-s5*` resources torn down and verified gone by name (§12).**

- **`cf` runs a .NET Worker project with no module rules and no `wrangler.jsonc`.** `cf build` / `cf dev` / `cf deploy` all resolve `import { generated } from "./cloudflare.dotnet.ts"`. The Wrangler defaults apply: `.bin` → `data`, `.wasm` → `wasm` (CompiledWasm), for hello, for 57 modules, for 171 and for 400 modules, and for the nested `managed/` and `managed/bcl/` layout. DEC-29 holds.
- **What `cf` "generates" is Build Output v1, not a `wrangler.config.ts`.** `.cloudflare/output/v1/config.json` plus `workers/default/worker.config.json` (+ `bundle/`). `wrangler.config.ts` is **not generated** unless the user (or `cf migrate`) writes one; if present at the project root `cf build` **does** honour it (proved with a `rules` override). So the SDK/template needs **no** `wrangler.config.ts` for DEC-29, but can ship one as an escape hatch.
- **`startup_time_ms`** is printed by `cf deploy` and `cf workers versions create` as `Worker Startup Time: N ms` (text), and is machine-readable as the field `startup_time_ms` of `cf workers versions get <id> --worker <name>` (JSON; same value as the deploy line). `cf build`, `cf deploy --dry-run` and `cf workers check` print no `startup_time_ms` (`check` prints a local CPU profile summary).
- **DO lifecycle created → renamed → deleted was applied by three real deploys; data survived the rename.**
- **Timer pump (DEC-65):** needed for `fetch`, `queue` and `scheduled` (local and, for fetch/queue, deployed). **Not needed** for Durable Object RPC methods (local and deployed). For Workflow steps it was **not needed deployed** (3 instances × 4 async C# calls on one isolate each, no pump) but **needed locally**. Keep emitting it everywhere (harmless).
- **New, important finding: overlapping invocations on one isolate permanently wedge the .NET runtime**, even with the pump on (§6). Reproduced locally (2 concurrent `fetch`, and a Workflow step overlapping a `scheduled` call). Deployed overlap was not tested (S2/S9 own concurrency).
- **Many modules:** 50 extra `.bin` (real BCL assemblies) cost about +1.5 s `cf deploy` and +8 ms startup; 171 extras (19.5 MiB raw / 7.5 MiB gzip) +10 s and 30 ms; 400 extras (49.8 MiB raw / 19.6 MiB gzip) +26 s and 57 ms. **No limit error up to 400 modules / 20 MiB gzip** on this account.

## 2. Environment

| Item | Value |
|---|---|
| `cf` / Wrangler / workerd | 1.0.0-rc.5 / 4.168.0 / workerd bundled with Wrangler (local) |
| .NET payload | S1 Release publish output (`spikes/S1/dotnet/bin/Release/net11.0/publish`, snapshotted to `spikes/S5/out/s1-publish`), staged by **S1's `stage.mjs` run with cwd=S5** (not copied) |
| Compat | `2026-11-17`, `no_nodejs_compat`, `no_nodejs_compat_v2` |
| Host | macOS arm64, Node 26.13.1; deploys from one laptop to the test account |
| Install | `spikes/package.json` workspaces list does not contain `S5` (not mine to edit). `spikes/S5/node_modules` is a hand-made set of symlinks (`cf`, `wrangler` → the S1 store entries, `@cfnet/spikes-shared` → `shared`, `.bin/*`). It is git-ignored. **A later `npm install` in `spikes/` may remove it; add `"S5"` to the workspaces list to make it permanent.** |

## 3. What was built (`spikes/S5/`)

- `cloudflare.config.ts` (spreads the fragment), **`cloudflare.dotnet.ts`** (hand-written stand-in: `env`, `exports`, `triggers` as functions of the Worker name; env switches `S5_PROFILE=full|lean`, `S5_DO_STEP=created|renamed|deleted`), `access.config.ts`, `spike.json`, `package.json`.
- `worker/host.mjs` (lazy runtime, `.bin`/`.wasm` imports, isolate id and per-kind counters, `pump()`), `worker/index.mjs` (entry kinds: `fetch`, `queue`, `scheduled`, `Pipeline` Workflow, `Recorder` Durable Object whose RPC method calls C#; `Counter`/`Tally` DO classes are generated). All entry kinds call the S1 C# exports `Hello.Greet` (sync) and `Interop.GreetAsync` (`Task.Delay` + a JS promise). A `Recorder` DO stores a log so queue/cron/workflow outcomes can be read back.
- `scripts/`: `build.mjs` (stage S1 output, `--extras N` BCL `.bin` modules under `managed/bcl/`, `--do-step`), `pump-matrix.mjs`, `deploy-timed.sh` + `ts.mjs` (elapsed-time prefixes), `capture-config.mjs`, `events.mjs` (Workers Logs events), `api-get.mjs` (read-only API GET), `seq.sh`.
- `PUMP` text binding selects `on` (pump), `off` (no pump; the awaited `end` record is trailing I/O and **masks** the hang when deployed, see §5), `strict` (no pump and no I/O after the C# call returns; the outcome is carried in memory and written by the next invocation as `prev=ok#N`). `strict` is the honest negative test.

## 4. Exit criteria

| Criterion | Status | Evidence |
|---|---|---|
| `cf deploy` succeeds unmodified with no custom rules | **Met** | every deploy in `results/deploy-*.log`; no `wrangler.*` file in `spikes/S5` |
| Fragment import resolved | **Met** | `cf build`, `cf dev`, `cf deploy`, `cf workers versions create` all load `cloudflare.config.ts` containing `import { generated } from "./cloudflare.dotnet.ts"`; the fragment's bindings/exports/triggers appear in `worker.config.json` |
| DO state transitions accepted | **Met** | §7 |
| `startup_time_ms` source identified | **Met** | §8 |

### 4.1 Generated config (shows items 1, 6; `results/generated-config-*.json`)

`cf build` output (`.cloudflare/output/v1`):

```
config.json                          {"producer":{"name":"wrangler","version":"4.168.0"},"buildContext":{"isPreview":false}}
workers/default/worker.config.json   name, compatibility*, domains, triggers, observability, env (bindings), exports, manifest
workers/default/bundle/              index.js, index.js.map, <sha1>-<name>.bin / .wasm
```

`manifest` (hello + full profile): `index.js: esm`, `<sha1>-dotnet.native.wasm: wasm`, `<sha1>-System.Private.CoreLib.bin: data`, the other three assemblies `data`, `index.js.map: sourcemap`. With 50 extras: **57 modules**, all `.bin` → `data`, including `managed/bcl/*.bin`. The 171/400 deploys were accepted with the same convention. Module names get a 40-hex content-hash prefix; the Worker's `import … from "./dotnet/managed/X.bin"` is rewritten by the bundler, so no code depends on names.

`no_bundle`, `find_additional_modules`, `rules`, `base_dir` appear **nowhere** in the handed-over config: Wrangler is run as the bundler with its own defaults (default rules, bundling on, module discovery by static `import`). Because the host imports every `.bin` statically, `find_additional_modules` is not needed.

**`wrangler.config.ts`.** `cf migrate --force --no-install` over a Wrangler project with `rules`, `find_additional_modules`, `base_dir`, `no_bundle`, `alias`, `define`, `minify`, `keep_names`, `tsconfig`, `build` wrote `wrangler.config.ts` using `defineWranglerConfig` from `wrangler/experimental-config` with **camelCase** keys (`baseDir`, `findAdditionalModules`, `noBundle`, `rules`, `alias`, `define`, `keepNames`, `minify`, `tsconfig`, `build`; see `results/migrate-wrangler.config.ts`). A hand-written `wrangler.config.ts` (`rules: [{ type: "Text", globs: ["**/System.Console.bin"] }]`, `results/wrangler.config.rules-probe.ts`) placed in `spikes/S5` changed that one module to `text` in the `cf build` manifest and printed Wrangler's "fallthrough" warning. So: user rules work in the experimental file, the default rules need no file.

### 4.2 Entry kinds and timer pump (shows items; `results/pump-*.json`)

Method: `scripts/pump-matrix.mjs`, strictly sequential (§6), N=3 (fetch/DO: 4) invocations per kind on one isolate, read back from the `Recorder` log (isolate id + per-isolate sequence). Local runs use a fresh `cf dev` per kind so a hang in one kind cannot mask another.

| Kind | Local, pump on | Local, no pump (`off`, `strict`) | Deployed, pump on | Deployed, no pump | **Verdict** |
|---|---|---|---|---|---|
| `fetch` | 4/4 | `off`: 1/4; `strict`: 1/4 (then "hung") | 4/4 (one isolate) and 14 more calls on one isolate | `off`: 4/4 over 2 isolates (**masked** by trailing DO I/O); **`strict`: 1/4**, then HTTP 500 `error code: 1101` | **pump required** (confirmed deployed) |
| `queue` consumer | 3/3 | `off` 1 then hang; `strict` 1 then hang | 3/3 one isolate | `off` 3/3 (masked); **`strict`: only `ok#1` completed**, messages 2+ never completed, redelivered | **pump required** (deployed too; `off` masks it) |
| `scheduled` | 3/3 (`/cdn-cgi/handler/scheduled`) | `off` 1 then hang; `strict` 1 then hang | cron ran every minute, always OK | cron: **every invocation got a fresh isolate** (`seq 1` every time, even while fetch kept another isolate warm), so a no-pump hang cannot show up on cron | **pump required** (local proof); on deployed cron it is moot because the isolate is never reused. Keep it. |
| Workflow steps | 3/3 | `off`: instance 1 ok, instance 2 stuck `running`; `strict`: same | 3/3 | **`strict`: 3/3 complete, each instance 4 async C# calls (5 steps) on one isolate** (`results/pump-deployed-strict-workflow.json`) | **not required deployed; required locally.** Keep the pump. Each Workflow instance got its own isolate (3 instances, 3 isolates). |
| DO RPC method | 4/4 | 4/4 | 4/4 | 4/4 (`off`, `strict`) | **not required** (no pump needed in a DO method; local and deployed) |

DEC-65 consequence: `queue` and `scheduled` need the pump; DO methods do not; Workflow steps differ between workerd local and the service. Emitting the pump for every kind is correct and cheap.

Entry-kind outcomes (observed): `queue` consumer runs .NET (messages produced by a `fetch` route through `env.JOBS.sendBatch`), batch delivery works; Workflow `exports.workflow` + `bindings.workflow` deployed and ran (steps call C#, one awaits an async C# method; output in the instance status); `scheduled` ran from a real cron `* * * * *` (first firing ≈ 12 min after the first deploy, then every minute; Workers Logs show **CPU 121–272 ms, wall 229–683 ms** per cron invocation because every one is a cold isolate that boots .NET; `results/events-scheduled-queue-exceptions.json`).

## 5. Why the matrix has three pump modes

The first deployed "no pump" run (`off`) passed 4/4, contradicting S1 (and the local result). Cause: my harness awaited a Durable Object RPC (`record(... "end")`) after the C# call; that I/O keeps the request context alive long enough for Mono's zero-delay timers to fire, so it acts as an accidental pump. `strict` removes all I/O after the C# call and then reproduces the hang deployed (`fetch` → 1101, `queue` → no completion). **Lesson for the SDK and for tests: a test of the pump must have no awaited I/O after the managed call returns.** (Spec WT-ASYNC-SEQ should say so.)

## 6. Finding: overlapping invocations wedge the runtime (concurrency)

Locally, with the pump **on**: one warm `GET /async?ms=300`, then 3 in parallel: the first returns 200, the other two fail within 4 ms with "Worker's code had hung", and **every later call on that isolate fails too** (the runtime is wedged until the isolate is replaced). Same effect with a Workflow step (30 ms `Task.Delay`) overlapping `scheduled` calls (the Workflow call finished; the scheduled ones and everything after hung). Likely cause: Mono keeps a single "timer already scheduled" flag that belongs to one request context; a second concurrent context reuses it, and when the first context ends the timeout is cancelled. Not tested deployed. This is S2/S9's area, but it matters here: queue batches, cron overlap, Workflow steps and `fetch` all share an isolate when warm. See Open issues.

## 7. DO lifecycle (DEC-47) (`results/deploy-05..07`, `generated-config-do-*.json`)

Class `Counter` (SQLite) with a stored counter; each step is a separate `S5_DO_STEP` build + `npx spike deploy`.

| Step | `exports` handed to Wrangler | `cf deploy` output | Result |
|---|---|---|---|
| created (`deploy-01`) | `Recorder: durableObject({storage:"sqlite"})`, `Counter: durableObject({storage:"sqlite"})`, binding `COUNTER → Counter` | `Durable Object exports reconciliation:` / `Created: Counter, Recorder` | counter incremented to 3 |
| renamed (`deploy-05`) | `Counter: durableObject({state:"renamed", renamedTo:"Tally"})`, `Tally: durableObject({storage:"sqlite"})`; code now exports `Tally` only; binding `COUNTER → Tally` | `Renamed: Counter → Tally` | `GET /counter/get` → `{class:"Tally", value:3}`, then `inc` → 4: **data survived** |
| renamed again (`deploy-06`) | identical | header printed, **no entries**: idempotent | accepted |
| deleted (`deploy-07`) | `Tally: durableObject({state:"deleted"})`; the `Counter` tombstone dropped in the same deploy; no binding | `Deleted: Tally` | accepted; the Durable Object namespace list for the account then contained only `cfnet-s5_Recorder` |

Notes: removing the `Counter` tombstone in the same deploy as the delete was accepted. Every export key must be a class/handler in the module (a stray `export const` made workerd fail to start: "Incorrect type for map entry"; the generator must not emit non-class exports).

## 8. `startup_time_ms` source (DEC-34)

| Command | Prints startup? |
|---|---|
| `cf deploy` | **Yes**, text line `Worker Startup Time: 26 ms` (before the bindings table) |
| `cf workers versions create` | **Yes**, `Worker Startup Time: 19 ms` |
| `cf workers versions get <id\|latest> --worker <name>` | **Yes, JSON**: top-level `"startup_time_ms": 25` (equals the deploy line for the same version) |
| `cf workers versions list` (API list) | no |
| `cf build`, `cf deploy --dry-run` | no |
| `cf workers check [--prebuilt]` | no `startup_time_ms`; prints JSON `bundle` sizes and local `startup` `{profileWindowMs, sampledTimeMs, activeTimeMs, garbageCollectionTimeMs, …}` plus a note "measured locally … not to predict startup time on Cloudflare" (hello: window 17.7 ms) |

Recommended CI source: `cf workers versions get latest --worker <name>` and read `.startup_time_ms` (JSON), or parse the `Worker Startup Time: (\d+) ms` line. Startup values observed: 17–30 ms for hello-class bundles (S1: 14–41), 57 ms at 400 extra modules.

## 9. Many modules (`results/deploy-many-*.log`, worker `cfnet-s5-many`, lean profile, same code)

Extras are real untrimmed BCL assemblies from the .NET 10 browser-wasm runtime pack renamed `.bin` under `managed/bcl/` and imported statically (the staged hello payload is 4 assemblies + the native wasm). `cf deploy` time = elapsed from `$ cf deploy` to "Deploy complete" in the harness log (includes build ≈ 3 s, upload, triggers ≈ 3.3–4 s; excludes Access apply and smoke).

| Extra modules | Total modules | Upload (raw / gzip) | `cf deploy` | "Uploaded" | Startup |
|---|---|---|---|---|---|
| 0 (baseline, 2 redeploys) | 7 | 3167 KiB / 1136 KiB | 13.6, 14.0 s | 8.1, 8.4 s | 17, 17 ms (18 first) |
| 50 (2 deploys) | 57 | 10 024 KiB / 3917 KiB | 15.6, 15.6 s | 9.3, 10.0 s | 27, 25 ms |
| 171 | 178 | 19 935 KiB / 7707 KiB | 23.4 s | 17.7 s | 30 ms |
| 400 (171 packs + duplicates under new names) | 407 | 51 043 KiB / 20 079 KiB | 40.0 s | 33.5 s | 57 ms |

First deploy of a brand-new Worker (domain + certificate creation, 0 extras, whole harness): 24 s wall. **No limit errors**; the larger numbers are far over the "10 MB gzip" figure in the docs, so this account's limit is higher (not probed beyond 20 MiB gzip). Startup grows with module count even though the modules are never read (~0.1 ms per module), so it stays a budget input. `.bin`/`.wasm` defaults held at every size; nested `managed/` and `managed/bcl/` are fine.

## 10. Other `cf` observations (feed US-DEP / US-ENV)

- **`cf deploy` provisions Queues** for a producer binding (`--provision` default true): `cfnet-s5-jobs` was created, and also the `deadLetterQueue` `cfnet-s5-dlq` named in the consumer trigger. Subsequent deploys list `env.JOBS (inherited)`.
- **Teardown is not symmetrical:** `cf workers delete --force` fails with `[10064] Cannot delete this Worker as it is a consumer for a Queue` until the consumer is removed (`cf queues consumers delete <consumer-id> --queue-id <id> --force`). The Workflow `cfnet-s5-pipeline` and both Queues **survive** the Worker deletion and need `cf workflows delete <name> --force` and `cf queues delete <id> --force`. Durable Object namespaces are deleted with the Worker.
- `cf deploy` prints the DO reconciliation block (`Created`/`Renamed`/`Deleted`), the bindings table, `Uploaded … (N sec)`, `Deployed … triggers (N sec)` and the Version ID.
- `cf dev -- --port N --test-scheduled` forwards to Wrangler; queues, Workflows, DOs and `/cdn-cgi/handler/scheduled` all work locally. Queue DLQ moves are simulated locally.
- Workers Logs per-invocation events give `eventType` (`fetch`, `jsrpc`, `queue`, `scheduled`, `workflow`), `outcome`, `cpuTimeMs`, `wallTimeMs`.

## 11. DEC statuses and recommendations

| DEC | Status after S5 | Recommendation |
|---|---|---|
| DEC-29 | **Confirmed** | `.bin`→Data, `.wasm`→CompiledWasm work with no rules, 7 to 407 modules, nested layout. Drop "S5 re-checks". Optionally ship a commented `wrangler.config.ts` escape hatch (camelCase keys, `defineWranglerConfig`). |
| DEC-07 / DEC-38 | Import resolution **confirmed** | `cf build/dev/deploy/versions create` resolve `./cloudflare.dotnet.ts`. |
| DEC-34 | **Source identified** | `Worker Startup Time: N ms` in `cf deploy` / `cf workers versions create`; JSON `startup_time_ms` via `cf workers versions get <id> --worker <name>`. |
| DEC-47 | **Confirmed** | created / renamed / deleted all accepted; data survives rename; reconciliation block is printed; idempotent. |
| DEC-65 | Narrow the claim | Pump needed for `fetch`, `queue`, `scheduled`; not needed for DO RPC; Workflow: not needed deployed, needed locally. Keep emitting for all but DO. Concurrency is a separate, serious issue (§6). |

## 12. Teardown and verification

Teardown order that worked: `SPIKE_WORKER=cfnet-s5-many npx spike teardown`; for `cfnet-s5`: remove the queue consumer (`cf queues consumers delete … --force`), then `npx spike teardown`, then `cf workflows delete cfnet-s5-pipeline --force`, then `cf queues delete` for the two Queue ids. Evidence:

- `npx spike verify` for `cfnet-s5` and for `SPIKE_WORKER=cfnet-s5-many`: Worker, Access app, `-admin`/`-service` policies and custom domain all "gone" (complete paginated listings); the shared token `cfnet-spikes` remains by design.
- `cf workflows list` and `cf queues list`: no `cfnet-s5*` entries (counts 0). Durable Object namespaces list: 0 matching `cfnet-s5`.

## 13. Deviations

- Wrangler is not given the Worker folder via a hand-made `wrangler.jsonc`; nothing needed it (planned fallback not used).
- The spec expects a generated `wrangler.config.ts`; there is none unless written by the user (§4.1).
- `S5` is not in `spikes/package.json` workspaces (I may not edit it); I symlinked `node_modules` (§2). `scripts/pump-matrix.mjs` imports `@cfnet/spikes-shared/lib/measure.mjs` (S2's file) for `resolveHost`.
- No new C#: the S1 publish output (Greet, GreetAsync) is reused for every entry kind.
- Scheduled (deployed) cannot show a no-pump hang (fresh isolate per cron run); the proof is the local test route.
- "Many modules" uses real BCL assemblies from the .NET 10 runtime pack (the .NET 11 pack/S1 output are trimmed to a handful of assemblies); beyond 171 modules the extras are duplicates under new names.

## 14. Open issues

1. **Concurrency wedge (§6)** needs a deployed repro and a fix or mitigation (serialise managed calls per isolate with a host-level mutex/queue; patch Mono's timer scheduling; or one request per isolate). Owners: S2/S9; affects DEC-65 and TR-18. High risk for queue batches and Workflows.
2. Deployed `scheduled` and Workflow isolate reuse could not be forced; per-kind deployed proof of the pump for them relies on the local run.
3. Cron cold invocations cost 121–272 ms CPU each (every cron run boots .NET); relevant to S2 and to cron-heavy designs.
4. `spikes/S5/node_modules` symlink workaround (§2).
5. Upper limit of modules/size was not found (20 MiB gzip accepted).

## 15. Proposed spec changes (not applied; `02-specification.md` is under another change)

1. **DEC-65** (§2, TR-18, WT-ASYNC-SEQ): current "expected but unverified for queue/scheduled/Workflow/DO" → "pump verified required for `fetch`, `queue`, `scheduled`; not needed in DO RPC methods; Workflow steps do not need it deployed but need it under `cf dev`; generator emits it for all but DO". Add to WT-ASYNC-SEQ: "no awaited I/O after the managed call returns, otherwise the test passes without the pump". Evidence: §4.2, §5.
2. **TR-18 / new TR**: add "overlapping invocations on one isolate wedge the .NET runtime permanently (pump on)": mitigation and test (WT-ASYNC-PAR). Evidence §6.
3. **DEC-29** (§2): "S5 owns the general cf module-rule question" → "Confirmed by S5: defaults apply unchanged to 7–407 modules and the nested `managed/` layout".
4. **§10 (fragment)** / DEC-07, line "resolution by cf's loader proven in S5" → "proven in S5 (`cf build/dev/deploy/versions create`)". Replace the "verify" paragraph (about the experimental `wrangler.config.ts`) by: "`cf` hands Wrangler no `wrangler.config.ts`; Build Output v1 `worker.config.json` is the handover; a user `wrangler.config.ts` is honoured; no module rules needed".
5. **DEC-34 / §12.2 `CloudflareStartupBudgetMs`, PT-START, §CI**: add the exact source: `cf workers versions get latest --worker <name>` → `startup_time_ms` (JSON), or the `Worker Startup Time: N ms` line of `cf deploy` / `cf workers versions create`. `cf workers check` does not report it.
6. **DEC-47**: add observed output text (`Durable Object exports reconciliation: Created|Renamed: A → B|Deleted`), "data survives rename", "re-deploying the same renamed config is a no-op", "dropping the old tombstone in the delete deploy is accepted", and the generator rule "export only classes/handlers" (§7).
7. **Packaging/DEC-29 note**: modules cost ≈ +0.1 ms startup each and ≈ +0.5 s deploy per 10 modules at BCL sizes; no limit hit at 407 modules / 20 MiB gzip (§9).
8. **cf lifecycle docs/CLI wrapper (US-DEP, teardown scripts)**: `cf deploy` auto-provisions Queues (and the DLQ); `cf workers delete` fails (10064) while a queue consumer exists; Workflows and Queues outlive the Worker (§10, §12).

## 16. Inputs for later phases

- **SDK packaging:** the staged layout (`dotnet.js` + loader patches + `managed/*.bin` + `dotnet.native.wasm` + generated `boot.generated.mjs`) works with `cf` unchanged; static imports of every `.bin`/`.wasm` are enough. Generate `cloudflare.dotnet.ts` as functions of the Worker name (`env`, `exports`, `triggers`) as in `spikes/S5/cloudflare.dotnet.ts`; `defineConfig` accepts spreading its output.
- **Host generator:** emit `pump(ctx, env)` in `finally` for `fetch`, `queue`, `scheduled` and Workflow steps (`this.ctx`); DO methods may skip it. No awaited I/O is needed after the managed call.
- **Concurrency:** design a per-isolate serialisation of managed calls before offering queue/Workflow samples (§6).
- **CI:** read `startup_time_ms` from `cf workers versions get`; use `spikes/S5/scripts/events.mjs` for per-invocation CPU/wall from Workers Logs.
- **Teardown helper (shared harness):** teach `spike teardown` to remove queue consumers, Workflows and Queues declared by the config (§10); today only Worker + Access + domain are handled.
- **Harness changes I would want:** (a) add `S5` to `spikes/package.json` workspaces; (b) a `spike deploy --log <file>` that timestamps `cf deploy`; (c) queue consumer/Workflow/Queue cleanup in `spike teardown`.
