# Spike S9 — JSON memory footprint: result

Status: **complete** (all option × payload cells measured or marked not applicable). Spec: `02-specification.md` §12.7, DEC-11, DEC-13, §6.3, §6.10, dependency ledger. Code: `spikes/S9/`; raw data: `spikes/S9/results/` (README lists the regenerating commands).

## 1. Summary

- **The binding constraint is CPU, not memory.** Mono's interpreter deserialises 1 MiB of JSON at about 2.6 MB/s with STJ, 3.3 MB/s with `Utf8JsonReader` (b) and 4.8 MB/s with the custom reader (d) (1,048,551 bytes / platform CPU). Platform-measured CPU for a 1 MiB step output: STJ deserialise **411 ms**, serialise 227 ms; `Utf8JsonReader/Writer` 317/270 ms; custom reader/writer 220/167 ms; **JS parse + typed handoff 27/15 ms**. A 100-row D1 result costs 7.4 ms (STJ), 5.9 ms (Utf8Json), 3.7 ms (custom), **0.43 ms (JS parse)** to deserialise. On a 10 ms CPU plan the STJ path already uses most of the budget on 100 rows.
- **Memory per operation is modest, but linear memory is driven by garbage churn.** One 1 MiB operation allocates 1.7–3.3 MB (JS-parse path: 0.2 MB serialising, 1.8 MB deserialising) and a peak managed heap (sampled after every operation) of 14–20 MB over a 4 MB base; the live heap after GC returns to 5–11 MB. But linear memory only grows: 60 operations in one isolate took it from 32 MiB to 55–80 MiB with a ≤ 11 MB live heap, and a deployed isolate that ran the whole benchmark reached **95.8 MiB**. The managed heap size is almost irrelevant; allocation volume of large objects between major GCs sets the high-water. That is S8's tuning problem (§12).
- **Options (a) and (b) have near-identical allocation profiles** (the object graph dominates). STJ source-gen costs +599 KB raw / +208 KB gzip over the harness baseline (three root types, incl. `JsonElement`); `Utf8JsonReader/Writer` alone +192 KB / +70 KB; a custom reader/writer **+35 KB / +14 KB**; JS-parse handoff +11 KB / +4 KB.
- **No trim or AOT warnings in any variant** (`TrimMode=full`, `JsonSerializerIsReflectionEnabledByDefault=false`, `EnableTrimAnalyzer`, zero IL/CS/CA warnings in all six publishes).
- **Recommendation:** user payloads keep STJ source-gen (a); internal frames use `Utf8JsonReader`/`Utf8JsonWriter` (b) (the settled DEC-11 fallback; no hand-rolled parser to own), with (d) kept as a post-POC size optimisation candidate; large results and step outputs are parsed/stringified in JS and cross as typed columnar arrays (c). DEC-11 stays valid for user types and is refined for frames and large payloads; DEC-13 gets a "columnar typed-array result frame" refinement (§9–§10).

## 2. Environment

| Item | Value |
|---|---|
| .NET SDK / runtime pack | 11.0.100 / `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` 11.0.0, Emscripten 6.0.2, Mono interpreter (no AOT, no jiterpreter), `InvariantGlobalization=true`, relinked, `PublishTrimmed` full |
| `cf` / Wrangler / workerd (local) | 1.0.0-rc.5 / 4.168.0 / `cf dev` workerd (S1's versions) |
| Compat | date `2026-11-17`, flags `no_nodejs_compat`, `no_nodejs_compat_v2` |
| Host | macOS arm64, 12 cores, **shared with other agents** (local timings noisy) |
| Deployed | Worker `cfnet-s9` on `https://cfnet-s9.cfapps.uk` behind Access (service token `cfnet-spikes`), Workers Logs enabled with invocation logs, `headSamplingRate: 1`; upload 3734 KiB raw / 1329 KiB gzip; Worker Startup Time 19 ms (single sample) |
| Date | 2026-11-25 |

## 3. What was built (`spikes/S9/`)

- `dotnet/`: `Model.cs` (one 8-column `Row`, `SmallRequest`, `D1Result`, checksum), `OptA.cs` (STJ source-gen `S9JsonContext`), `OptB.cs` (`Utf8JsonReader`/`Utf8JsonWriter`, hand-written mapping), `OptC.cs` (JSImport/JSExport typed handoff), `MiniJson.cs` (option d: `MiniReader`, `MiniWriter`, no `System.Text.Json`, only CoreLib + `Utf8Parser`/`Utf8Formatter`), `Program.cs` (harness exports `Load`, `Run`, `Stats`, `Serialize`, `DeserializeOnce`, `CollectNow`). `-p:S9Opt=all|none|a|b|c|d` compiles a subset for the size matrix.
- `worker/`: `host.mjs` (lazy init, payload store, JS side of option c), `payloads.mjs` (deterministic synthetic payloads and the independent JS checksum), `index.mjs` (routes `/run`, `/verify`, `/stats`, `/load`, `/gc`, `/payloads`, `/unload`; timer pump per DEC-65).
- `scripts/`: `build.mjs` (runs S1's build with this directory as cwd), `local-bench.mjs` (fresh isolate per case), `deploy-bench.mjs` (platform CPU via Workers Logs), `size-matrix.mjs`, `table.mjs`, `platform.mjs`, `cases.mjs`.

**Payloads** (generated in JS, identical bytes fed to every strategy; include non-ASCII, a surrogate pair, quotes, `\n`, nulls):

| Name | Content | UTF-8 bytes |
|---|---|---:|
| `small` | request object: scalars, nested object, 3 tags, nullable note | 324 |
| `d1` | D1 `all()` shape `{"results":[100 × {8 columns}],"meta":{…}}` | 18,397 |
| `step` | same shape, 5,582 rows, largest result under 1 MiB (Workflow step limit) | 1,048,551 |
| `raw` | the DEC-13 array form `{"columns":[…],"rows":[[…]×100],"meta":{…}}` (same 100 rows) | 12,169 |

Row columns: `id` int, `name`, `email`, `score` double, `active` bool, `created_at`, `note` nullable string, `qty` int.

**Options.** (a) STJ source-gen; (b) `Utf8JsonReader`/`Utf8JsonWriter` with hand-written mapping; (c) JSON in V8 (`JSON.parse`/`JSON.stringify`) with typed handoff in **one** crossing per operation (scalars plus columnar `int[]`/`double[]`/`string[]`, materialised into the same .NET object graph, so the end state equals the other options); (c-bytes) opaque `byte[]` crossing only, in each direction, which is the cost to add to (a)/(b)/(d) when the JSON must cross the boundary as bytes; (d) `MiniJson`. For `raw`, STJ deserialises to `JsonElement[][]` then maps cells; serialising `raw` with STJ source-gen is **not applicable** (no POCO-row to array mapping without a custom converter, which would be option b code).

**Reproducing on a fresh clone.** `spikes/package.json` has no `S9` workspace entry (the shared owner will add one; this spike does not edit that file), so S9 borrows S1's installed tools. From the repo root: `cd spikes && npm install` (installs S1's `cf`, `wrangler` and the shared harness; `.npmrc` sets the linked strategy), then `ln -s ../S1/node_modules spikes/S9/node_modules`, and keep the symlink out of git with `echo spikes/S9/node_modules >> .git/info/exclude` (`.gitignore`'s `node_modules/` does not match a symlink). Then `cd spikes/S9 && node scripts/build.mjs`. Once S9 is a workspace, delete the symlink and run `npm install`. Same text in `spikes/S9/README.md`.

**Correctness.** `GET /verify` (local and deployed): every strategy's deserialised object matches the checksum computed in JS from `JSON.parse`, and every serialised output parses back to exactly the source object, for all payloads and both directions; all 16 deserialise cells OK, 15 serialise cells OK, 1 n/a. Output size differs by escaping: STJ and `Utf8JsonWriter` use the default encoder (non-ASCII and `"` as `\uXXXX`, +2.7 % to +5.9 % bytes: 18,893 vs 18,397 for `d1`), (c) and (d) write raw UTF-8.

## 4. Method

| Number | Source | Authoritative? |
|---|---|---|
| CPU per operation | **Platform**: Workers Logs `cpuTimeMs` per invocation (matched by a `rid` query parameter). Each request runs N operations (N chosen from local timing so one request is ≈ 0.3–1.7 s). `cpu/op = (median request CPU − median n=0 request CPU) / N − empty-loop per iteration`. n=0 fixed cost **1 ms**; empty loop **0.08 µs** per iteration (`opt=none`, N=500,000). 7 warm requests per case (first-in-isolate and payload-loading requests excluded), 326 requests in total, all with platform CPU. `cpuTimeMs` is an integer: resolution error ≤ ±0.5 ms per request (≤ 0.3 % of a typical request). | **Yes** |
| Managed allocations per op | `GC.GetAllocatedBytesForCurrentThread` delta over n operations / n (also the first operation separately). Local, deterministic (3 runs identical to the byte for most cells). | local, deterministic |
| Managed heap | `GC.GetTotalMemory(false)` sampled every 8th operation (peak) and after `GC.Collect()` (steady). | local, deterministic |
| Linear-memory high-water | `Module.HEAPU8.byteLength` before and after; **one fresh `cf dev` isolate per case**, 3 runs (identical across runs for the step cases). Starts at 32 MiB (link-time initial heap) and grows in coarse steps (32 → 38.4 → 46.1 → 55.4 → 66.5 → 79.8 → 95.8 MiB). | local, deterministic |
| Local ms/op | `performance.now` in local workerd | **No** (shared machine; indicative only; deployed CPU is 2.5–5× the local time) |
| RSS delta (indicative V8 + malloc) | process-tree RSS around the run, local | indicative only |
| Trimmed size | `dotnet publish` output of each `S9Opt` variant, raw/gzip -9/brotli; delta against `none` (harness with no JSON strategy) | deterministic |

Deployed memory is not sampled per case: all deployed requests ran in **one isolate** (isolate ids seen: 1), so deployed linear memory is cumulative (max seen 95.8 MiB).

## 5. Measurements

Per option and payload. "alloc/op" = managed bytes allocated per operation over n operations; "1st-op alloc" includes one-time costs (pooled buffers, statics); "peak heap" is `GC.GetTotalMemory(false)` sampled after **every** operation when n ≤ 64 (all step cells; every 8th operation for the n = 3000 `small` cells), so it is a lower bound of the transient peak inside one operation (allocation per op is the upper-side bound); "heap after GC" is the steady live heap after `GC.Collect` (base after runtime init is 4.0–4.2 MB); "linear MB" is the linear memory after the payload is loaded and after n operations; GC counts are over n operations; deployed CPU is the platform figure per operation with the p25–p75 range over 7 requests and the N used.

Local runs: 3 (one fresh isolate per case per run). Cells show the median of the runs that succeeded.

| Payload | Dir | Option | alloc/op (managed) | 1st-op alloc | peak heap sampled | heap after GC | linear MB (base → after n ops) | gen0/gen1/gen2 GCs over n | local ms/op (noisy) | deployed CPU µs/op (platform) p25–p75 |
|---|---|---|---:|---:|---:|---:|---|---|---:|---|
| small | deser | (a) STJ source-gen | 970 B | 42840 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.048 | 120.95 (120.06–126.46), n=6164, 7 warm req |
| small | deser | (b) Utf8JsonReader/Writer | 664 B | 6128 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.032 | 99.55 (96.83–102.7), n=9375, 7 warm req |
| small | deser | (c) JS parse + typed handoff | 608 B | 1160 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.008 | 14.48 (14.13–15.38), n=36000, 7 warm req |
| small | deser | (d) custom MiniJson | 1625 B | 4720 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 1/0/0 (n=3000) | 0.026 | 74.79 (73.67–77.1), n=11688, 7 warm req |
| small | deser | (c-bytes) opaque bytes crossing only | 344 B | 704 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.004 | 1.94 (1.86–2), n=69231, 7 warm req |
| small | ser | (a) STJ source-gen | 366 B | 95072 B | 4.1 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.032 | 80.66 (78.94–83.43), n=9574, 7 warm req |
| small | ser | (b) Utf8JsonReader/Writer | 5126 B | 46728 B | 4.1 MB | 4.0 MB | 32.0 → 32.0 | 3/0/0 (n=3000) | 0.036 | 88.26 (87.13–91.41), n=8411, 7 warm req |
| small | ser | (c) JS parse + typed handoff | 0 B | 192 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.006 | 6.84 (6.8–7.35), n=50000, 7 warm req |
| small | ser | (d) custom MiniJson | 1174 B | 2176 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.017 | 49.22 (48.4–50.92), n=17647, 7 warm req |
| small | ser | (c-bytes) opaque bytes crossing only | 0 B | 344 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=3000) | 0.004 | 2.47 (2.45–2.6), n=75000, 7 warm req |
| d1 | deser | (a) STJ source-gen | 30071 B | 83752 B | 4.0 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 1.700 | 7353.85 (7249.92–7407.23), n=178, 7 warm req |
| d1 | deser | (b) Utf8JsonReader/Writer | 29337 B | 34864 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 1.350 | 5900.82 (5720.64–5914.34), n=222, 7 warm req |
| d1 | deser | (c) JS parse + typed handoff | 31937 B | 32912 B | 4.0 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.150 | 429.42 (422.17–439.92), n=2000, 7 warm req |
| d1 | deser | (d) custom MiniJson | 35038 B | 38360 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 1.030 | 3748.22 (3721.01–3875.77), n=294, 7 warm req |
| d1 | deser | (c-bytes) opaque bytes crossing only | 18416 B | 18776 B | 5.8 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.010 | 10.92 (10.61–11.19), n=30000, 7 warm req |
| d1 | ser | (a) STJ source-gen | 19060 B | 151800 B | 5.9 MB | 4.2 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 1.050 | 4118.97 (4056.04–4214.21), n=294, 7 warm req |
| d1 | ser | (b) Utf8JsonReader/Writer | 84796 B | 125840 B | 11.8 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 1.240 | 4933.26 (4810.34–5060.34), n=240, 7 warm req |
| d1 | ser | (c) JS parse + typed handoff | 3728 B | 4304 B | 4.0 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.110 | 275.59 (261.09–286.26), n=3000, 7 warm req |
| d1 | ser | (d) custom MiniJson | 83999 B | 86576 B | 11.3 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.710 | 2999.92 (2950.76–3032.3), n=417, 7 warm req |
| d1 | ser | (c-bytes) opaque bytes crossing only | 0 B | 344 B | 4.0 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.010 | 24.76 (24.39–25.52), n=30000, 7 warm req |
| step | deser | (a) STJ source-gen | 1678144 B | 1776968 B | 14.1 MB | 5.1 MB | 32.0 → 46.1 | 2/0/0 (n=6) | 76.333 | 411249.92 (408374.92–421374.92), n=4, 7 warm req |
| step | deser | (b) Utf8JsonReader/Writer | 1677856 B | 1683520 B | 14.2 MB | 5.0 MB | 32.0 → 46.1 | 2/0/0 (n=6) | 64.333 | 316599.92 (309799.92–329399.92), n=5, 7 warm req |
| step | deser | (c) JS parse + typed handoff | 1813200 B | 1814288 B | 16.5 MB | 6.7 MB | 32.0 → 55.4 | 3/0/0 (n=6) | 7.333 | 27023.73 (25702.3–28595.16), n=42, 7 warm req |
| step | deser | (d) custom MiniJson | 2027096 B | 2030976 B | 16.2 MB | 5.0 MB | 32.0 → 55.4 | 3/0/0 (n=6) | 53.000 | 220166.59 (211749.92–221916.59), n=6, 7 warm req |
| step | deser | (c-bytes) opaque bytes crossing only | 1048568 B | 1048928 B | 12.0 MB | 5.0 MB | 32.0 → 38.4 | 0/0/0 (n=6) | 0.167 | 527.7 (517.7–539.92), n=900, 7 warm req |
| step | ser | (a) STJ source-gen | 1077073 B | 5353376 B | 16.3 MB | 10.7 MB | 32.0 → 38.4 | 0/0/0 (n=6) | 42.167 | 227428.49 (225785.64–229857.06), n=7, 7 warm req |
| step | ser | (b) Utf8JsonReader/Writer | 3301481 B | 3357224 B | 17.7 MB | 6.7 MB | 32.0 → 46.1 | 0/1/1 (n=6) | 53.333 | 270499.92 (268083.26–275499.92), n=6, 7 warm req |
| step | ser | (c) JS parse + typed handoff | 201080 B | 201656 B | 6.6 MB | 6.7 MB | 32.0 → 32.0 | 0/0/0 (n=6) | 3.833 | 14999.92 (14955.05–15147.36), n=78, 7 warm req |
| step | ser | (d) custom MiniJson | 3145696 B | 3163552 B | 20.0 MB | 6.7 MB | 32.0 → 46.1 | 0/1/1 (n=6) | 35.667 | 166749.92 (165437.42–168062.42), n=8, 7 warm req |
| step | ser | (c-bytes) opaque bytes crossing only | 0 B | 344 B | 5.1 MB | 6.7 MB | 32.0 → 32.0 | 0/0/0 (n=6) | 0.167 | 1141.03 (1130.48–1161.03), n=1800, 7 warm req |
| raw | deser | (a) STJ source-gen | 141715 B | 183456 B | 4.3 MB | 4.1 MB | 32.0 → 32.0 | 3/0/0 (n=100) | 2.270 | 9894.66 (9740.52–10108.94), n=133, 7 warm req |
| raw | deser | (b) Utf8JsonReader/Writer | 29705 B | 35816 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.960 | 3964.78 (3944.01–4111.74), n=313, 7 warm req |
| raw | deser | (c) JS parse + typed handoff | 31937 B | 32912 B | 4.0 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.160 | 448.92 (431.92–461.17), n=2000, 7 warm req |
| raw | deser | (d) custom MiniJson | 35406 B | 39248 B | 4.0 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.790 | 2909.01 (2833.69–2947.97), n=385, 7 warm req |
| raw | deser | (c-bytes) opaque bytes crossing only | 12192 B | 12552 B | 5.2 MB | 4.0 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.010 | 8.36 (8.24–8.46), n=30000, 7 warm req |
| raw | ser | (a) STJ source-gen | n/a | | | | | | | STJ source-gen has no mapping from POCO rows to JSON arrays … |
| raw | ser | (b) Utf8JsonReader/Writer | 43741 B | 84784 B | 7.8 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.980 | 3894.31 (3864.61–3909.16), n=303, 7 warm req |
| raw | ser | (c) JS parse + typed handoff | 3728 B | 4304 B | 4.0 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.110 | 273.48 (270.55–279.17), n=2727, 7 warm req |
| raw | ser | (d) custom MiniJson | 44991 B | 47568 B | 7.6 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.630 | 2703.7 (2670.09–2744.67), n=476, 7 warm req |
| raw | ser | (c-bytes) opaque bytes crossing only | 0 B | 344 B | 4.0 MB | 4.1 MB | 32.0 → 32.0 | 0/0/0 (n=100) | 0.010 | 17.92 (17.84–18.09), n=30000, 7 warm req |


Notes on the table:
- (c) alloc/op counts only the managed side; V8-heap allocation is not in this figure. The RSS delta around 6 `step` deserialisations was ≈ 26 MB for (a)/(b), ≈ 29 MB for (d) and ≈ 35 MB for (c) (local process tree, indicative, includes V8 heap for the parsed JSON).
- **(c) when only the body bytes exist:** the host must first turn bytes into a string (`TextDecoder.decode`; skipped if the string comes from `request.text()`). Deployed platform CPU per decode, 7 requests each (`results/decode.json`): **2.07 ms for the 1 MiB `step` payload** (p25–p75 1.94–2.12), 28.6 µs for `d1`, 0.70 µs for `small`. Add it to (c)'s deserialise figures: 1 MiB 27.0 + 2.1 = **29.1 ms** (+7.6 %), 100 rows 0.43 ms + 0.03 ms. It does not change the ranking.
- (c-bytes) is **not an alternative**: it is the crossing cost to add to (a)/(b)/(d) when JSON crosses as bytes (deserialise: 1 MiB `Uint8Array` → `byte[]` 0.53 ms; serialise: `byte[]` → JS 1.14 ms; 100 rows: 11 µs / 25 µs; small: 2 µs).
- (b) and (d) serialise into a growing buffer that doubles (peak 17.7 and 20.0 MB for `step`); neither is pooled; (a) uses STJ's pooled buffers and retains about 4 MB afterwards (heap after GC 10.7 MB for `step`/ser).
- The 1 MiB cells in a single request: n is small (4–8) because each operation costs 0.2–0.4 s deployed.

### 5.1 Linear memory under churn (60 operations in one fresh isolate, `step`, local, `results/local-step-n60.json`)

| Option | deser: linear MiB after 60 ops | ser: linear MiB after 60 ops |
|---|---:|---:|
| (a) STJ | 79.8 | 55.4 |
| (b) Utf8Json | 66.5 | 55.4 |
| (c) JS parse + typed handoff | 66.5 | 38.4 |
| (d) custom | 66.5 | 55.4 |
| (c-bytes) | 46.1 | 32.0 |

Live managed heap after GC is 5–11 MB in all rows. The growth is garbage from large objects (1–3.3 MB per operation) that SGen reclaims late. The deployed isolate, which ran `/verify` and every case, reached 55.4 → 66.5 → 79.8 → 95.8 MiB (the last step during `step`/deser/(c), 42 operations in one request).

### 5.2 Which GC APIs work on Mono wasm

| API | Works? |
|---|---|
| `GC.GetAllocatedBytesForCurrentThread()` | **Yes, precise** (a 1000-byte array shows ≥ 1000). Used for all alloc/op figures. |
| `GC.GetTotalMemory(false)` | Yes. |
| `GC.GetTotalAllocatedBytes(false)` | Returns 0 before the first GC and only advances at GC time (12.9 MB after a few collections): **not usable for per-operation allocation**. |
| `GC.GetGCMemoryInfo()` | Does not throw; fields are 0 until a GC has run, then low-fidelity (heap 1.8 MB, committed 1.1 MB after a run): informational only. |
| `GC.CollectionCount(n)` | Yes. |

### 5.3 Trimmed size (`results/size-*.json`)

| Variant | total raw | Δ raw vs `none` | total gzip | Δ gzip | Added assemblies (KiB raw) | IL/CS/CA warnings |
|---|---:|---:|---:|---:|---|---:|
| `none` (harness only) | 3,117,419 | — | 1,135,495 | — | — | 0 |
| (a) STJ source-gen | 3,716,244 | **+598,825** | 1,343,155 | **+207,660** | `System.Text.Json` 224, `Encodings.Web` 29, `System.Memory` 14, `System.Collections` 7.5, `System.Security.Cryptography` 7, `System.IO.Pipelines` 6; CoreLib +260 | 0 |
| (b) `Utf8JsonReader/Writer` | 3,309,771 | **+192,352** | 1,205,322 | **+69,827** | `System.Text.Json` 72, `Encodings.Web` 29, `System.Memory` 16; CoreLib +60 | 0 |
| (c) JS parse | 3,128,683 | +11,264 | 1,139,612 | +4,117 | none (CoreLib +1, `InteropServices.JavaScript` +1) | 0 |
| (d) MiniJson | 3,152,235 | **+34,816** | 1,149,022 | **+13,527** | none (CoreLib +18) | 0 |
| all four | 3,751,060 | +633,641 | 1,357,673 | +222,178 | as (a)+(b) | 0 |

The (a) delta is larger than S1's measured +409,266 raw / +135,855 gzip for one record because this context has three root types, an array-of-`JsonElement` type (`RawFrame`) and `Row[]`; S1's number is the floor for a tiny context. The baseline here is 52 KB smaller than S1's hello because `System.Console` is not referenced.

## 6. Exit criteria

| Criterion (§12.7) | Status | Evidence |
|---|---|---|
| A table of measurements per option and payload | **Done** | §5: 4 options plus the bytes-crossing cost × 4 payloads × 2 directions = 39 cells measured, 1 n/a (STJ source-gen serialising array rows) |
| Peak and steady managed heap, linear-memory high-water, allocations per operation, CPU, trimmed size per option | **Done** | §5, §5.1, §5.3; allocation API works (§5.2); CPU is platform-reported |
| A recommendation per path (internal frames, user payloads, large step outputs) | **Done** | §8 |
| The ledger entry updated | **Proposed**: ledger update proposed (spec fold by orchestrator); spikes do not edit specs 00–03 | §10, proposals 2–3 |
| Fallback (STJ for user types, `Utf8JsonReader/Writer` for internal frames, JS-side parsing for large D1 results if (c) wins) | (c) wins by 8–17× CPU for ≥ 100 rows (7.6–14× for 1 MiB including the decode step); internal frames use (b), the settled fallback (§8) | §5, §8 |

## 7. Correctness and trim findings

- **Trim/AOT safety:** all strategies publish with zero trim/analyzer warnings (`TrimmerSingleWarn=false`). STJ is reflection-free with `JsonSerializerIsReflectionEnabledByDefault=false`; every call passes a source-generated `JsonTypeInfo`. (b) and (d) use no reflection. (c) uses source-generated JS marshallers (arrays of `int`, `double`, `string`, nullable `string[]` elements work; 13-parameter JSImport and 12-parameter JSExport worked).
- **No reflection fallback hit:** the Worker served all 16 verify cells without a runtime "reflection disabled" exception.
- **Source-gen limitation:** STJ source-gen cannot map the DEC-13 array-row form to POCOs without a custom converter; the practical STJ route (`JsonElement[][]` then manual mapping) costs 9.9 ms for 100 rows (2.5× (b)) and allocates 142 KB/op against 30 KB.
- **Escaping:** the default encoder escapes non-ASCII and quotes; output is 2.7–5.9 % larger than raw UTF-8 (1,077,024 vs 1,048,551 bytes for `step`). Behaviour users may notice.
- **(d) MiniJson limits** (deliberate, documented in `MiniJson.cs`): property names without escapes; no depth limit; numbers through `Utf8Parser` (no big numbers; it accepts some malformed number text that a strict parser would reject); invalid UTF-8 decodes to U+FFFD silently; `NaN`/`Infinity` written by `Utf8Formatter` would be invalid JSON. Verified only on the S9 payloads (escapes, surrogate pair, null, nested array). It has **no conformance suite or fuzzing**; adopting (d) after the POC needs a conformance suite, fuzzing, strict number validation (it must reject malformed numbers) and a depth limit, and it is only appropriate for frames produced by our own host (`JSON.stringify` output).
- **(c) semantics:** JS `JSON.parse` yields doubles; `int`/`long` extraction needs explicit checks (DEC-27); `Date` parsing is not involved.
- The garbage-churn linear-memory growth (§5.1) appears for every strategy that allocates large objects; it is not a defect of one serializer.

## 8. Recommendation per path

| Path | Recommendation | Why |
|---|---|---|
| **Internal frames** (binding call bodies, error frames, small JSON; ≤ ~1 KB) | **(b) `Utf8JsonReader`/`Utf8JsonWriter`** (the settled DEC-11 fallback; decision for the POC). HTTP frame heads stay text/tab-separated (§6.3). **(d)** is a post-POC size optimisation candidate only (see below). | Small payloads cost 49–75 µs (d), 88–100 µs (b), 80–121 µs (a) per operation: negligible next to per-request overhead, so size and ownership decide: (b) is a vetted parser with nothing for us to own and is already in the closure whenever user JSON (a) is used. Data kept as measured: (d) is +35 KB raw vs +192 KB for (b), would save about 157 KB raw when an app does not otherwise need `System.Text.Json`, and is 1.3–1.8× cheaper than (b) in the interpreter. **Post-POC candidate:** (d) is adopted only after a conformance suite and fuzzing exist, number validation rejects malformed numbers, and a depth limit is added (none of these exist today, §7). |
| **User payloads** (`Request.Json<T>()`, `Response.Json`, DO RPC, queue messages, KV values) | **(a) STJ source-gen** via `WorkersJsonContext` (DEC-11 unchanged). | The only option with typed user POCOs, correct RFC 8259 handling and a security story. Cost is acceptable for typical sizes: ~120 µs deser / ~80 µs ser for 300 B, 7.4 ms deser / 4.1 ms ser for 100 rows (about 1.25× (b) on deser, 0.83× on ser). Allocation per operation is the same as (b). |
| **Large results and step outputs** (D1 results beyond a few dozen rows; Workflow step results up to 1 MiB) | **(c) JSON in JS, typed columnar handoff**; or no parse in .NET at all (pass the bytes through when .NET does not need the fields). | 8–10× less CPU than the best .NET parser (d) and 14–17× less than STJ for 100 rows and 1 MiB (1 MiB: 27 ms deser, 15 ms ser vs 220–411 / 167–270 ms), allocates 5–16× less on serialise (0.2 MB vs 1.1–3.3 MB), and its linear-memory churn is the smallest (§5.1). Pure bytes crossing is cheap (0.5 ms in, 1.1 ms out per MiB) but then .NET still has to parse (priced above). |
| **User-typed large payloads** (user POCO ≥ ~50 KB) | STJ (a) remains the only typed route; document CPU cost (≈ 0.4 s per MiB deserialise deployed) and offer a raw/JS-side API (`Request.Text()`, `JsonElement`-free passthrough). | No generic way to hand arbitrary user POCOs through typed arrays without per-type generated code. |

## 9. DEC-11, DEC-13 and the STJ ledger

- **DEC-11:** STJ source-gen **stays** for user types: measured, trim-clean, memory acceptable. "Internal frames use `Utf8JsonReader/Writer` directly" **is confirmed** for the POC (decision: no hand-rolled parser); the custom reader/writer (d) is a post-POC size optimisation candidate; large payloads are parsed in JS (option c). DEC-11 can drop "provisional" for user payloads once the owner accepts the CPU numbers.
- **DEC-13:** "batched, framed byte/UTF-8 messages, one crossing per operation" **holds** (one crossing per operation in every strategy). Refinement: results that are large or numerous cross as **one call of typed columnar arrays** (`int[]`, `double[]`, `string[]`, plus meta scalars) after JS-side parsing, not as JSON bytes that .NET parses. The 13-argument call used here is the shape.
- **Ledger, `System.Text.Json`:** Accept; replace "+409 KB raw / +136 KB gzip" by the measured range **+599 KB raw / +208 KB gzip with three root types including `JsonElement` (S1's one-record floor: +409/+136); `Utf8JsonReader/Writer` alone +192 KB / +70 KB; custom reader/writer +35 KB / +14 KB**. TR-15 (memory too high for 128 MB) is **not realised at single-operation level**: one 1 MiB operation peaks at 14–20 MB managed (sampled after each operation) over a 4 MB base. The measured risks are CPU (interpreter throughput) and garbage churn (§5.1), which are S8's to tune and the docs' to warn about.

## 10. Proposed spec changes

1. **DEC-11:** keep STJ source-gen for user types; keep "Internal frames use `Utf8JsonReader/Writer` directly" (confirmed for the POC) and add "large payloads (D1 results, step outputs) are parsed in JS (S9 option c); a custom reader/writer (S9 option d) is a post-POC size optimisation candidate, adopted only after a conformance suite and fuzzing". Status: Settled for user types and internal frames once accepted.
2. **Ledger `System.Text.Json`:** update the size to +599 KB raw / +208 KB gzip (three root types), add the (b) and (d) deltas above, cite S9 for the memory and CPU figures.
3. **Ledger:** no new dependency row for the POC. Record the custom frame reader/writer (S9 option d, +35 KB raw / +14 KB gzip, about 157 KB raw less than (b) when `System.Text.Json` is otherwise unused) as a **post-POC** candidate that needs a conformance suite, fuzzing, strict number validation and a depth limit first.
4. **§6.3:** state that D1 results and Workflow step outputs above a threshold (suggest 8 KB or 32 rows) cross as a columnar typed-array call after `JSON.parse` in the host, with the measured CPU (§5) as rationale; keep the array-row JSON form (smaller: 12.2 KB vs 18.4 KB for 100 rows) as the fallback frame. Interop budget: still one crossing.
5. **§6.10:** replace the "Memory footprint (S9)" bullet by the measured result: no memory blocker at 1 MiB, CPU cost per MiB (STJ ≈ 0.41 s deser / 0.23 s ser deployed), default-encoder escaping, and a diagnostic or documentation warning for large `Json<T>()` payloads.
6. **TR-15:** mark as "mitigated; not realised at single-operation level"; add a new risk "JSON CPU on the Mono interpreter (about 2.6 MB/s STJ, 3.3 (b), 4.8 (d) for 1 MiB deserialise) against the plan CPU limit" with the JS-side route as mitigation. DEC-34 style: CPU numbers come from Workers Logs.
7. **§6.8:** add that linear-memory high-water follows allocation churn of large objects (60 × 1 MiB operations: 55–80 MiB with a ≤ 11 MB live heap), so budgets should use allocation volume per request, not live heap.
8. **Tests:** CT-FRAME covers the frame JSON read/write (escapes, surrogate pairs, malformed input); a conformance and fuzz suite is the entry condition for the post-POC custom reader/writer (d); PT-MEM gains the 1 MiB step-output case.
9. **§12.7 / OQ-13:** record S9 as complete and OQ-13 as resolved with the numbers above.

## 11. Teardown

Only one Worker was deployed in S9: `cfnet-s9` (no variants). It was deployed twice (the benchmark, then again in fix round 1 for the decode measurement), so teardown was run twice; the evidence below is from the final one (2026-11-25, after the last deployed measurement). Command: `cd spikes/S9 && SPIKE_WORKER=cfnet-s9 npx spike teardown`, then `SPIKE_WORKER=cfnet-s9 npx spike verify` (read-only). Output (the harness' `result_info` pagination lines removed):

```
== teardown cfnet-s9

$ cf workers delete cfnet-s9 --force

$ /Users/ahall/gitlab/cloudflare-net/spikes/shared/node_modules/.bin/cf-access-policy remove -c access.config.ts --env-file /Users/ahall/gitlab/cloudflare-net/.env --yes
delete    application cfnet-s9
delete    policy cfnet-s9-admin
delete    policy cfnet-s9-service
verify: worker cfnet-s9: gone (workers 1 listed over 1 page(s))
verify: access app cfnet-s9: gone (apps 1 listed over 1 page(s))
verify: access policies cfnet-s9-admin/-service: gone (policies 2 listed over 1 page(s))
verify: custom domain cfnet-s9.cfapps.uk: gone (domains 1 listed over 1 page(s))
verify: shared service token cfnet-spikes: present, kept by design (local secret file present)
---
== verify (read-only) cfnet-s9
verify: worker cfnet-s9: gone (workers 1 listed over 1 page(s))
verify: access app cfnet-s9: gone (apps 1 listed over 1 page(s))
verify: access policies cfnet-s9-admin/-service: gone (policies 2 listed over 1 page(s))
verify: custom domain cfnet-s9.cfapps.uk: gone (domains 1 listed over 1 page(s))
verify: shared service token cfnet-spikes: present, kept by design (local secret file present)
```

Resources by name, all verified gone after teardown: Worker `cfnet-s9`; custom domain `cfnet-s9.cfapps.uk`; Access application `cfnet-s9`; Access policies `cfnet-s9-admin` and `cfnet-s9-service`. The shared service token `cfnet-spikes` was **kept by design** (shared by all spikes). The listing counts show the account holds no other `cfnet-s9*` resource: one Worker, one Access app, two policies and one custom domain remain in the account, none of them S9's.

## 12. Deviations

- **Harness:** `spikes/package.json` was not modified (owned by others), so S9 is not an npm workspace; `spikes/S9/node_modules` is a symlink to `../S1/node_modules` (excluded locally through `.git/info/exclude`), `scripts/build.mjs`/`stage.mjs` reuse S1's build and stager with this directory as cwd (S2's pattern). The csproj keeps the name `HelloWorker.csproj` for the same reason. `scripts/platform.mjs` is a local copy of the Workers Logs query helper (`spikes/shared/lib/measure.mjs` was uncommitted S2 work at the time).
- **Added beyond the brief:** the `raw` (DEC-13 array form) payload, the (c-bytes) crossing-cost option, the 60-operation churn run and the `/verify` correctness route.
- **Deployed memory** was not measured per case (one isolate served everything; cumulative). Per-case memory is from fresh local isolates; V8-heap memory is only indicated by local process RSS.
- **Trimmed size** is from `dotnet publish` output, not from separate deployments per option; only the all-options build was deployed (upload 3734 KiB raw / 1329 KiB gzip).
- The per-case local and deployed memory figures come from the all-options build, so the assemblies of unused options are in every baseline.
- `STJ` deserialisation of `raw` uses `JsonElement[][]` (the practical source-gen route); serialising `raw` is not applicable.
- Concurrent requests on one isolate (DEC-65 "untested") were **not** tested: every benchmark operation is synchronous, so S9 cannot say anything about them.
- **Fix round 1 (review):** the local matrix (3 runs plus the 60-operation run) was re-run after changing the heap sampling to every operation for n ≤ 64; the peak-heap column changed only for `step`/ser/(b) (15.1 → 17.7 MB) and (d) (14.7 → 20.0 MB), everything else is identical. The decode cost (`results/decode.json`) needed a second deployment of `cfnet-s9`, torn down again (§11).
- Several early local runs (r1 first attempt) had `fetch failed` cells from `cf dev` start races; r1 was re-run and all 3 runs are complete, no cell is missing.

## 13. Limitations, open issues and inputs for S8

**Limitations of the deployed CPU figures (item to read before using them):**
- **Contention.** `cpuTimeMs` is CPU time, not wall time, so queueing is excluded, but a shared machine still moves it (cache, frequency, neighbours). The 7-request spread shows it: the p25–p75 width is 4.2 % of the median in the median cell and the widest cells are the fastest ones (`step`/deser/(c) 10.7 %, `d1`/ser/(c) 9.1 %, `small`/deser/(c) 8.6 %); min–max range up to 24 % (`small`/ser/(c)). Differences between options smaller than about 10 % (for example (a) vs (b) on `small` ser, 81 vs 88 µs) are therefore **not** resolved; the 1.3×+ gaps and the 8–17× gap for (c) are.
- **Order effects.** All 326 requests ran **sequentially in one isolate** (isolate ids seen: 1), cases interleaved within each repetition but in a fixed order and not randomised. Every case therefore ran against an isolate whose linear memory and GC state had grown over the run (95.8 MiB at the end) and whose JIT-less interpreter caches were warm. A case measured later may pay for GC work caused by earlier cases; this would raise, not lower, the later cases' CPU. Cold and payload-loading requests were excluded, so first-use costs are not in the figures. Repetitions (7) were taken across the whole sweep rather than back to back, which spreads, but does not remove, drift.
- One colo path, one version of the Worker, platform CPU in whole milliseconds (±0.5 ms per request).

Open: (1) concurrency on one isolate and async continuations are untested (S2/S5); (2) MiniJson conformance is untested beyond the S9 payloads; (3) V8-heap cost of option (c) on a deployed isolate is not measured (local RSS only); (4) deployed linear memory per case in a fresh isolate not measured (one isolate, cumulative); (5) deployed numbers are from one colo path and one isolate; (6) the platform CPU is reported in whole milliseconds.

**Inputs for S8 (heap and GC sizing):**
- Baseline after runtime init: linear memory 32 MiB (the link-time initial heap, `WasmInitialHeapSize` 33,554,432), managed heap 4.0–4.2 MB, no GC yet.
- Linear memory grows in steps of roughly ×1.2 (32 → 38.4 → 46.1 → 55.4 → 66.5 → 79.8 → 95.8 MiB) and never shrinks. 6 × 1 MiB operations: +6 to +23 MiB; 60 operations: 55–80 MiB; the deployed isolate reached **95.8 MiB** (managed live heap ≈ 5–11 MB at the time), which with V8 heap and the rest approaches the 128 MB isolate limit.
- Driver is allocation volume of large objects (0.2–3.3 MB per 1 MiB operation) between major GCs: gen2 GCs were 0–1 in 6 operations, so SGen reclaims `byte[]`/array garbage late. S8 should test `MONO_GC_PARAMS` (nursery size, `soft-heap-limit`) specifically against this repeated-1 MiB workload and the `step` serialise/deserialise churn, and test whether an explicit `GC.Collect()` after a large operation lowers the high-water.
- Usable APIs for S8's measurement code: `GC.GetAllocatedBytesForCurrentThread` (precise), `GC.GetTotalMemory`, `GC.CollectionCount`; `GetTotalAllocatedBytes` and `GetGCMemoryInfo` are not trustworthy before a GC (§5.2). Linear memory is read as `Module.HEAPU8.byteLength`.
- CPU is the first limit hit: the Mono interpreter deserialises 1 MiB at ≈ 2.6 MB/s (STJ), 3.3 (b) and 4.8 (d); 1 MiB of JSON costs 0.2–0.4 s CPU in .NET. Budget request CPU, not only memory.
- Deployed fixed per-request CPU for a trivial synchronous export call: 1 ms; empty loop 0.08 µs per iteration.
- The `step` payload at 1,048,551 bytes is the Workflow step limit; holding both the input bytes (1 MiB) and the object graph (≈ 2–5 MB live) is cheap; the transient garbage is the issue.
