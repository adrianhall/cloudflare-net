# Spike S11: loader-patch fragility across runtime versions: result

Status: **complete** (local only; no deploys, no cloud commands, no downloads). Spec: DEC-64 (mandatory loader patch step), DEC-48 (relinked glue), S10's scheduler-hook assertions (A1–A6). Code: `spikes/S11/` (kept), plus a small refactor in `spikes/S1/` and `spikes/shared/`. Raw data: `spikes/S11/results/` (`targets.json`, `functional.json`, `diff-metrics.json`).

## 0. Spike definition

- **What the spike will build:** a dry-run harness, `spikes/S11/`, that applies the DEC-64 loader patch set (S1's P1–P6 and B1, as implemented in `spikes/S1/scripts/stage.mjs`), S10's scheduler-hook layout assertions A1–A6 (`spikes/S10/scripts/assert-runtime.mjs`) and the `cfw-scan` allow-list counts (`spikes/shared/cli/cfw-scan.mjs`) to the browser-wasm runtime-pack JS files of every .NET version available locally. It records the expected and actual match count per patch, per file and per version.
- **What it will show us:** how many patches and assertions survive a runtime version change, what kind of change breaks them (minifier renames, reordered code, or logic changes), and how hard each break is to adapt. This gives a measured basis for choosing between in-place patching, in-place patching with a tested-version list and a CI canary, or pinning and shipping pre-patched files.
- **Why we need this spike:** DEC-64 makes the patch step mandatory, and so far it has only been tested against 11.0.0. If patches break on every servicing release, users can't publish until we ship an SDK update, and the distribution model has to change before implementation starts.

## 1. Summary

- **Servicing releases did not break anything; a major version did.** The two .NET 10 packs found (10.0.9 and 10.0.14, five servicing releases apart) have runtime JS that is identical except for an embedded git hash (and the version string in `dotnet.runtime.js`): every patch count, assertion and scan result is identical between them. Between 10.0.14 and 11.0.0 the files differ materially (`dotnet.js` 37,898 → 36,540 B, `dotnet.runtime.js` 198,480 → 197,545 B, prebuilt glue 145,050 → 121,713 B).
- **Against .NET 10 the original DEC-64 patch set fails the build (as designed) and would also have failed to protect us:** of P1–P6, P1, P3, P5 and P6 fail their counts, P2 *passes its count but its replacement is wrong* (a silent break: first request returns 500), and only P4 is correct. Counting matches alone is not a sufficient safety net.
- **One break is not detected by any count:** the .NET 10 `dotnet.runtime.js` itself contains two literal Node-only `import("process")` calls (11.0.0 has none). No original patch targets that file for them; the build passes the counts and then fails in Wrangler's bundler ("Could not resolve process"). `cfw-scan` has no rule that would flag it.
- **The breaks were cheap to adapt:** a version-tolerant patch set (captured identifiers, count ranges, post-conditions, one new patch) passes all of P1–P6 on 10.0.9, 10.0.14 and 11.0.0, B1 passes everywhere, and the staged worker serves hello and async interop under `cf dev` for .NET 10.0.9, 10.0.14 and 11.0.0 (HTTP 200). On 11.0.0 the adapted set yields the same output as the original (modulo one renamed local) and also serves 200.
- **S10's assertions A1–A4 (scheduler layout in `dotnet.runtime.js`) held on every single-thread Mono pack; A5/A6 (Emscripten glue) hold only on the relinked 11.0.0 glue**, not on any prebuilt glue, including 11.0.0's: they match the unminified relink output.
- **Recommendation:** in-place patching, written as version-tolerant patterns with post-conditions and a semantic guard, plus a **tested-version list** (untested `major.minor` fails with a diagnostic, an untested servicing release proceeds only if every assertion passes) and a **CI canary** that runs this harness plus the functional check against the newest packs. Do not move to pre-patched files now (§10).

## 2. Environment and inputs

| Item | Value |
|---|---|
| Date | 2026-11-26 |
| Host | macOS arm64, Node 26.13.1, .NET SDK **11.0.100 only** (`dotnet --list-sdks`) |
| Workloads (`dotnet workload list`) | `wasm-tools` 11.0.100, `wasm-experimental` 11.0.100. **No .NET 10 workload, no .NET 10 SDK.** |
| Mono single-thread runtime packs found (the DEC-01/02 target) | **10.0.9** and **10.0.14** (NuGet cache `microsoft.netcore.app.runtime.mono.browser-wasm`), **11.0.0** (SDK `packs/`) |
| Other `browser-wasm` packs found (informational, not a target) | 11.0.0 Mono **multithread** pack, 11.0.0 **CoreCLR** browser-wasm pack (both in SDK `packs/`) |
| Not found / not available | any other version; nuget.org is blocked, nothing was downloaded |

Targets (a target = the three JS files S1's stage step patches, as `stage.mjs` would read them):

| Target | `dotnet.js` / `dotnet.runtime.js` | `dotnet.native.js` (Emscripten glue) |
|---|---|---|
| 10.0.9 prebuilt glue, 10.0.14 prebuilt glue | publish output of `spikes/S11/b1` (net10.0, SDK 11, runtime pack = the 10.x pack; hashes identical to the pack's files) | the pack's prebuilt glue (identical to what the 10.x publish ships: no `wasm-tools` for 10, the SDK prints "Publishing without optimizations") |
| 11.0.0 prebuilt glue | publish output (identical to the pack's files) | the pack's prebuilt glue |
| 11.0.0 relinked glue | same | the glue regenerated by the native relink (`InvariantGlobalization=true`), i.e. what S1 ships (DEC-48) |

## 3. Method

1. Everything runs on copies under `spikes/S11/out/` (git-ignored); packs are only read. `scripts/build-inputs.mjs` publishes a tiny project once per version to obtain the SDK-generated bundler-friendly `dotnet.js` (B1 input) and, for 11.0.0, the relinked glue.
2. **S1's patch set is imported, not copied.** `stage.mjs` was a script with side effects, so the patch table was refactored into `spikes/S1/scripts/patches.mjs` (data: id, file, pattern, replacement, expected count, kind, `when`) which `stage.mjs` now consumes. **S1 behaviour is unchanged**: staging with six different flag sets (`--config Release`, `--audit`, `--keep-node-imports --audit`, `--config Debug --raw-runtime`, `--webcil`, `--icu-shard EFIGS`) produced byte-identical `worker/dotnet` trees with the old and new `stage.mjs` (hashes compared); S1's `npm run build` (clean, scan: 0 findings, 11 accepted) and `npm run scan:bundle` still pass. Two optional S1 additions support S11: `stage.mjs --patches <module>` (default unchanged) and a range form `[min, max]` for `expected`; `HelloWorker.csproj` accepts `-p:S1Tfm=net10.0 -p:S1Runtime=<ver>` (defaults unchanged). The staged assembly and `boot.generated.mjs` differ from a pre-refactor build only because the git commit embedded in the assembly's informational version changed.
3. **S10 is read, not modified.** `assert-runtime.mjs` is an executable with side effects, so `lib.mjs` parses its `expect("file","id","pattern",count)` lines (and records the source line) and evaluates the same patterns, exactly as S10 does, on the *patched* copy.
4. **`cfw-scan`** is reused through a new exported `scanPaths()` (the CLI's output is unchanged: compared byte-for-byte on `worker/` in text and JSON). S1's pinned allow list is applied to the copies.
5. A dry run applies each patch in stage order and applies only patches whose count is acceptable, so one failure does not hide later ones; failures carry an old snippet (11.0.0) and a new snippet (the version under test).
6. **Counts are not enough**, so a *functional check* was added: stage S1's worker from each version's `HelloWorker` publish with a given patch set, start `cf dev` on a private port, request hello, async-import and bytes routes, and stop only the process group that was started.

## 4. Version × patch table

Counts are actual/expected matches of the **original** S1 pattern in the file named. "Silent break" = the count matches but the replacement is wrong (§5).

| Patch (file) | 10.0.9 | 10.0.14 | 11.0.0 prebuilt glue | 11.0.0 relinked glue |
|---|---|---|---|---|
| P1 probe → `WebAssembly.validate` (`dotnet.js`) | **FAIL** 0/1 | **FAIL** 0/1 | ok 1/1 | ok 1/1 |
| P2 native wasm must be a Module (`dotnet.js`) | **silent break** 1/1 | **silent break** 1/1 | ok 1/1 | ok 1/1 |
| P3 `new Function("proxy",…)` (`dotnet.runtime.js`) | **FAIL** 0/1 | **FAIL** 0/1 | ok 1/1 | ok 1/1 |
| P4 jiterpreter `new WebAssembly.Module(` (`dotnet.runtime.js`) | ok 3/3 | ok 3/3 | ok 3/3 | ok 3/3 |
| P5 Node `import()` in loader (`dotnet.js`) | **FAIL** 2/4 | **FAIL** 2/4 | ok 4/4 | ok 4/4 |
| P6 `import("node:module")` (`dotnet.native.js`) | **FAIL** 0/1 | **FAIL** 0/1 | ok 1/1 | ok 1/1 |
| P7 diagnostic: loader env flags (`dotnet.js`) | **FAIL** 0/1 | **FAIL** 0/1 | ok 1/1 | ok 1/1 |
| P8 diagnostic: Emscripten env flags (`dotnet.native.js`) | ok 1/1 | ok 1/1 | ok 1/1 | ok 1/1 |
| B1 boot config (SDK-generated `dotnet.js`) | pass (5 assets) | pass (5 assets) | pass (5 assets) | pass (5 assets) |
| A1 timer tick is a named function (`dotnet.runtime.js`) | ok | ok | ok | ok |
| A2 single native timer slot (`dotnet.runtime.js`) | ok | ok | ok | ok |
| A3 background-exec flag (`dotnet.runtime.js`) | ok | ok | ok | ok |
| A4 three `safeSetTimeout` sites (`dotnet.runtime.js`) | ok 3/3 | ok 3/3 | ok 3/3 | ok 3/3 |
| A5 glue exports `safeSetTimeout` (`dotnet.native.js`) | **FAIL** 0/1 | **FAIL** 0/1 | **FAIL** 0/1 | ok 1/1 |
| A6 `safeSetTimeout` body (`dotnet.native.js`) | **FAIL** 0/1 | **FAIL** 0/1 | **FAIL** 0/1 | ok 1/1 |

Pass counts (original patch set; P1–P6 count passes include P2's silent break):

| Target | P1–P6 count passes | P1–P6 actually correct | B1 | A1–A6 |
|---|---|---|---|---|
| 10.0.9 prebuilt glue | 2/6 (P2, P4) | 1/6 (P4) | pass | 4/6 (A1–A4) |
| 10.0.14 prebuilt glue | 2/6 (P2, P4) | 1/6 (P4) | pass | 4/6 (A1–A4) |
| 11.0.0 prebuilt glue | 6/6 | 6/6 | pass | 4/6 (A1–A4) |
| 11.0.0 relinked glue | 6/6 | 6/6 | pass | 6/6 |

Informational packs (not targets): the 11.0.0 Mono multithread pack passes P1–P8 but fails A1–A6 (the runtime layout differs; A4 finds 5 `safeSetTimeout` sites, not 3); the 11.0.0 CoreCLR pack fails P2, P3, P4, P5, P7 and all of A1–A6 (different runtime, different loader). Both confirm the patch set is runtime-flavour-specific.

### How different are the files? (`results/diff-metrics.json`)

| From → to | `dotnet.js` | `dotnet.runtime.js` | `dotnet.native.js` (prebuilt) |
|---|---|---|---|
| 10.0.9 → 10.0.14 | 37,898 → 37,898 B; **identical after stripping the 40-hex gitHash** | 198,479 → 198,480 B; **identical after stripping gitHash and version string** | 145,050 → 145,050 B; **identical after stripping gitHash** |
| 10.0.14 → 11.0.0 | 37,898 → 36,540 B, different | 198,480 → 197,545 B, different | 145,050 → 121,713 B, different |
| 11.0.0 prebuilt → relinked | identical | identical | 121,713 → 187,455 B (relink output is unminified) |

## 5. Break classification (10.x vs 11.0.0)

| Patch | Class | Old snippet (11.0.0) | New snippet (10.0.14) | Adaptation effort |
|---|---|---|---|---|
| P1 | **logic change** (code removed) | `e=()=>(async()=>{try{return new WebAssembly.Module(Uint8Array.from(atob("AGFz…"),e=>e.codePoint…` | the probes are `async()=>WebAssembly.validate(new Uint8Array([0,97,115,…]))`; no byte-compile exists | trivial: the patch is unnecessary on 10; allow count 0 and assert the post-condition "no `new WebAssembly.Module(` left in `dotnet.js`" |
| P2 | **rename → silent break** | `const o=await e.pendingDownloadInternal.response,…;if("function"==typeof WebAssembly.compileStreaming&&…)n=await WebAssembly.compileStreaming(o)` (replacement hard-codes `o.arrayBuffer()`) | response variable is `t` (`const t=await e.pendingDownloadInternal.response,o=t.headers…`), `o` is the content-type string | small: capture the response variable (`compileStreaming\((\w+)\)`) |
| P3 | **rename** | `new Function("proxy",a)(r)` | `new Function("proxy",s)(r)` | trivial: capture the argument |
| P4 | none | `new WebAssembly.Module(` ×3 | same | none (the pattern names no minified identifier) |
| P5 | **logic change** | `import(…"process")`, `"fs"`, `"url"` (4 sites) | `"process"` ×2 and `"module"` ×1 (3 sites); no `fs`/`url` | small: add `module`, allow a count range, assert "no literal webpackIgnore `import()` left" |
| P5b (new) | **new construct in another file** | `dotnet.runtime.js`: none | `dotnet.runtime.js`: `(await import(/*! webpackIgnore: true */"process")).argv…` and `et.process=await import(/*! webpackIgnore: true */"process")` | small to write; **only found because Wrangler failed**, no count or scan rule covered it |
| P6 | **logic change** (specifier) | `await import("node:module")` | `await import("module")` followed by `createRequire`, `require("fs")`, `require("path")` | trivial: accept both specifiers |
| P7 (diagnostic) | **reorder/removal** | `…,Se=!Me&&!Ee,Ue="/";let Pe={}…` | `…,Ie=!ke&&!Se;let Ue={}…` (the `Ue="/"` constant is gone) | small: insert after the end of whatever statement declares the flag |
| P8 (diagnostic) | none | `var ENVIRONMENT_IS_SHELL = …;` | same (Emscripten names are stable) | none |
| A5/A6 | **not a version change: glue shape** | unminified relink glue: `Module['safeSetTimeout'] = safeSetTimeout;` | prebuilt glue is minified (same on 11.0.0 prebuilt) | not adapted: they describe the relinked glue; the S10 hook would need a second pattern if prebuilt glue must be supported |

Classes in total: **2 renames** (P2, P3), **3 logic changes** (P1, P5, P6), **1 reorder/removal** (P7), **1 new site not covered by any patch** (P5b), **0 files moved or removed**. None of the breaks are minifier renames *between servicing releases*; all are 10→11 changes in the loader's own code.

### The silent break (P2)

With the original P2 the count is 1/1 on 10.x, so S1's strict stage step passes. The staged worker then fails at the first request. Measured with `scripts/mixed-original-p2.mjs` (adapted set except P2 original), 10.0.9 and 10.0.14: hello and async-import both **HTTP 500** (`TypeError: Cannot read properties of undefined (reading 'arrayBuffer')`; the async-import route then reports `Runtime module already loaded`). Exact-count assertions detect *absence or multiplicity* of a pattern, not the correctness of an identifier hard-coded in the replacement.

## 6. Adapted patterns

`spikes/S11/scripts/adapted.mjs` (same ids; also usable from S1 with `stage.mjs --patches ../S11/scripts/adapted.mjs`):

| Patch | Adapted pattern / change | 10.0.9 | 10.0.14 | 11.0.0 relinked | Unambiguous on 11.0.0? |
|---|---|---|---|---|---|
| P1 | same pattern, count `[0,1]`; post-condition | ok 0 | ok 0 | ok 1 | yes (1 match, same output) |
| P2 | `let (\w+);if\("function"==typeof WebAssembly\.compileStreaming&&"application\/wasm"===\w+\)\1=await WebAssembly\.compileStreaming\((\w+)\);else\{.*?WebAssembly\.compile\(\w+\)\}` → `let $1;{const cfwBuf=await $2.arrayBuffer();…$1=cfwBuf}` | ok 1 | ok 1 | ok 1 | yes (1 match; output identical to the original's after renaming the local `cfwBuf`→`e`) |
| P3 | `new Function\("proxy",(\w+)\)` → `cfwNoCompile("proxy",$1)` | ok 1 | ok 1 | ok 1 | yes (byte-identical output) |
| P5 | `import\(/\*! webpackIgnore: true \*/"(process\|fs\|url\|module)"\)`, count `[1,10]` | ok 3 | ok 3 | ok 4 | yes (4 matches, byte-identical output) |
| P5b (new) | same literal-import pattern in `dotnet.runtime.js`, count `[0,10]`, self-contained throwing replacement | ok 2 | ok 2 | ok 0 | yes (0 matches: no change) |
| P6 | `await import\(['"](?:node:)?module['"]\)` | ok 1 | ok 1 | ok 1 | yes (byte-identical output) |
| P7 | `(\w+)=!(\w+)&&!(\w+)((?:,[^;]*?)?;)` → keep the tail, append the diagnostic after the statement end | ok 1 | ok 1 | ok 1 | yes (byte-identical output) |

Post-conditions (forbidden constructs absent after patching: byte-compile in loader, literal Node `import()` in loader and runtime, `new Function` / `new WebAssembly.Module(` in runtime, Node `import("module")` in glue): **pass on all four targets** with the adapted set. "No literal Node `import()` left in `dotnet.runtime.js`" is the post-condition that would have caught the P5b gap without Wrangler.

### Functional check (`results/functional.json`; `cf dev`, private port, hello + async-import + bytes)

| Runtime | Original set | Adapted set | Adapted set with original P2 |
|---|---|---|---|
| 10.0.9 | stage fails at P1 ("expected 1 match(es), found 0") | **stage ok; hello 200 (".NET 10.0.9"), async-import 200, bytes 200** | stage ok; hello 500, async-import 500 |
| 10.0.14 | stage fails at P1 | **stage ok; hello 200 (".NET 10.0.14"), async-import 200, bytes 200** | stage ok; hello 500, async-import 500 |
| 11.0.0 (relinked) | stage ok; hello 200, async-import 200 | stage ok; hello 200, async-import 200, bytes 200 | stage ok; hello 200 |

(The original set's staging stops at the first failing patch, P1; the full list of failing counts is §4.) The 10.x workers use the **prebuilt** 10 glue, since no .NET 10 `wasm-tools` is installed.

## 7. B1 (boot config)

Where the boot config lives: **inlined in the SDK-generated `_framework/dotnet.js`**, between `/*json-start*/` and `/*json-end*/`, next to the `import` list of the bundler-friendly build (`WasmBundlerFriendlyBootConfig=true`), in all three versions; it is not a separate file. The runtime pack's own `dotnet.js` is a template with the markers `/*! bundlerFriendlyImports */` and `/*! dotnetBootConfig */`, present in 10.0.9, 10.0.14 and 11.0.0 alike. B1 (`"resolvedUrl": X` → `buffer: X, resolvedUrl: "bundle://X"`) applies on all three: markers found, 5 asset entries (`resolvedUrl`) in each, no entry left untransformed, resource keys identical in shape.

**Caveat:** the generated file depends on the *SDK*, not the runtime pack. Only SDK 11.0.100 is installed, so the "10.x" B1 inputs are SDK 11 generating config for a 10.x runtime pack (a combination users of SDK 10 would not have). B1 against a real SDK 10 output is **untested**.

## 8. `cfw-scan`

Findings with no allow list, and with S1's pinned allow list (`spikes/S1/cfw-scan.allow.json`, entries for `dotnet/…` files). "Unaccounted" = findings the allow list does not cover; "count mismatches" = allow entries whose pinned count differs.

| Target | Unpatched: findings (no allow list) | Original-patched: findings / accepted / unaccounted / count mismatches | Adapted-patched: findings / accepted / unaccounted / count mismatches |
|---|---|---|---|
| 10.0.9 prebuilt glue | 21 | 14 / 11 / 3 / 3 | 12 / 11 / 1 / 3 |
| 10.0.14 prebuilt glue | 21 | 14 / 11 / 3 / 3 | 12 / 11 / 1 / 3 |
| 11.0.0 prebuilt glue | 19 | 9 / 9 / 0 / 0 | 9 / 9 / 0 / 0 |
| 11.0.0 relinked glue | 19 | 9 / 9 / 0 / 0 | 9 / 9 / 0 / 0 |
| 11.0.0 Mono multithread (info) | 19 | 9 / 9 / 0 / 0 | 9 / 9 / 0 / 0 |
| 11.0.0 CoreCLR (info) | 11 | 10 / 7 / 3 / 4 | 10 / 7 / 3 / 4 |

(The 9 accepted per 11.0.0 target are the loader/runtime/glue entries; the allow list's two `prelude.mjs` entries are only scanned in S1's own tree.)

What remains on 10.x after the *adapted* patches, i.e. why the allow list does not pass there as is:
- `dotnet.js`: **6** non-literal `import()` sites against a pin of 4: .NET 10's loader has two more, `(await import(I(n))).config` for loading a config module (two call sites); new code; believed unreachable because our boot config is an object, but that path was not exercised.
- `dotnet.native.js`: `instantiateStreaming` appears **2×** (feature test and call) against a pin of 1.
- `dotnet.native.js`: the `convertJsFunctionToWasm` site is `new WebAssembly.Module(new Uint8Array(bytes))`; the allow entry's `contains` text `new WebAssembly.Module(bytes)` does not match it (**0 vs 1**), and the site is reported unaccounted. The allow-list `contains` is also source-text based, so it is as fragile as the patches.
- **Gap:** no scan rule flags the literal Node-builtin `import()` calls that Wrangler rejects. After the *original* patches on 10.x two such calls remain in `dotnet.runtime.js` and the scan reports nothing about them.

## 9. `dotnet.native.js` glue (DEC-48)

- Tested: the **prebuilt** glue of 10.0.9, 10.0.14 and 11.0.0, and the **relinked** 11.0.0 glue. P6/P8 pass on both 11.0.0 glues; A5/A6 pass only on the relinked one (the prebuilt glue is minified).
- **Not tested: the relinked glue of .NET 10.** No .NET 10 `wasm-tools` workload is installed (`dotnet workload list` shows 11.0.100 only; nothing was installed), so the SDK built the 10.x outputs with the prebuilt runtime ("Publishing without optimizations"). A relinked 10.x glue would be a third file shape; assume P6, P8 and A5/A6 need re-checking.
- Implication: a user without `wasm-tools` gets prebuilt glue, on which S10's A5/A6 fail even on 11.0.0 (S1 found the P6/P8 patterns also had to accept both glue shapes). The assertion set needs a decision: require `wasm-tools` (DEC-48's recommendation) or carry two patterns per assertion.

## 10. What this means for the distribution model

Evidence: servicing releases are patch-neutral (10.0.9 ≡ 10.0.14 for our purposes); a major version breaks 5 of 6 required patches (one of them silently) and adds an uncovered site; adapting took small, mechanical changes that then worked on all three versions and in workerd.

| Option | Verdict |
|---|---|
| **In place only** (patch at build, assert counts, fail on mismatch) | Not enough as built: counts passed on a wrong patch (P2) and missed a site (P5b). Needs the hardening below. Servicing releases are safe, so users are not blocked every month. |
| **In place + tested-version list + CI canary (recommended)** | Matches the evidence. Majors need a deliberate SDK release (they break patches), servicing releases mostly do not. The canary makes the break visible before users hit it. |
| **Pin and ship pre-patched files** | Not justified now: servicing releases do not break the patches, so pinning buys little, and it would mean redistributing modified Microsoft files and rebuilding per release. Keep as the escape hatch if the canary shows a servicing release breaking patches (decision rule: two servicing breaks within a release cycle). |

Hardening required for "in place":
1. **No hard-coded minified identifiers in replacements**: capture them from the match (P2, P3). Lint: a replacement may only contain identifiers that come from capture groups or from our own `cfw*` helpers.
2. **Assert post-conditions, not only counts**: after patching, forbidden constructs must be absent (byte-compile, `new Function`, `new WebAssembly.Module(`, literal Node `import()` in *any* of the three files). This is what catches P5b.
3. **Counts as ranges per tested version** where the number legitimately differs (P1 0–1, P5 1–10), with the post-condition carrying the real guarantee.
4. **A functional smoke test per tested version** (stage + `cf dev` hello/async), because a correct-looking count can still produce a broken Worker.
5. **Tested-version list** compiled into the SDK. Untested `major.minor` → build error with a named diagnostic (opt-out property); untested servicing release of a tested major.minor → proceed if every assertion and post-condition passes, with an informational message.
6. **Canary job** (CI, with network): resolve the newest browser-wasm pack of each supported major plus the next preview, run S11's harness (patches, A1–A6, scan, functional), fail with the patch id.

## 11. Open items / not tested

- **.NET 10 `wasm-tools`/relinked glue and an SDK 10** were not available; the relinked 10.x glue and a genuine SDK-10 boot config are untested (§7, §9).
- Only **two** .NET 10 servicing versions and one major step (10→11) exist locally; "servicing releases are patch-neutral" rests on one pair five releases apart. Previews/RCs of 11 and 12 were not available (nothing downloaded), so the distance a *minor* servicing change can cause remains unmeasured beyond that pair.
- The functional check covers hello, async interop and bytes in `cf dev` only; **S10's scheduler hook (host side) was not run on .NET 10**, only its layout assertions (A1–A4 pass there).
- Nothing was deployed: the 10.x workers were not deployed to Cloudflare, so deploy-time validation (codegen, 10021) for 10.x is untested.
- The adapted set is a proposal in `spikes/S11/scripts/adapted.mjs`; **S1's own `patches.mjs` still contains the original patterns** (not adopted, so S1's recorded results stay valid).
- A process note: a cleanup command in this spike used a broad `pkill -f "workerd serve"` once before it was replaced by a process-group kill of only the started `cf dev`; processes of other agents' local dev servers running at that moment may have been terminated. The harness now never kills by name.

## 12. Proposed spec changes

1. **DEC-64 (loader patch step): amend.** Current: the patch step is mandatory and asserts exact match counts. Proposed: (a) replacements must not hard-code minified identifiers (capture them); (b) the step asserts **post-conditions** (forbidden constructs absent in `dotnet.js`, `dotnet.runtime.js` and `dotnet.native.js`) as well as counts, counts may be ranges per tested version; (c) a **tested-version list** ships with the SDK: untested `major.minor` fails the build (diagnostic below, opt-out `CloudflareAllowUntestedRuntime`), an untested servicing release proceeds when all assertions pass; (d) each tested version has a functional smoke test (`WT-LOADER-FUNCTIONAL`). Evidence: §4–§6 (P2 silent break; P5b uncovered; servicing releases identical).
2. **§12: add "S11 — Loader-patch fragility across runtime versions"** with the §0 definition; exit criteria: patch/assertion/scan results per local runtime pack documented; failures classified; one adapted set proven on every local Mono pack including a functional check; distribution model chosen (here: in place + tested-version list + CI canary). Status: complete, see `spike-s11-result.md`.
3. **New diagnostics** (numbers after the existing CFW2011-class): **CFW2012 "untested runtime pack"** (pack version not in the tested list; error for untested `major.minor`, info for untested servicing); **CFW2013 "loader patch mismatch"** (names patch id, file, expected vs actual count or the failed post-condition; same class as S10's CFW2011 assertion failures); **`cfw-scan` rule `node-builtin-import`** flagging a literal `import("process"|"fs"|"url"|"module"|"node:*")` in any output file when Node compat is off (the rule that would have caught P5b).
4. **CI canary test `CT-RUNTIME-CANARY`**: a scheduled job that restores the newest `Microsoft.NETCore.App.Runtime.Mono.browser-wasm` per supported major (and the next preview), runs the S11 harness (patches, A1–A6, scan, functional) and fails with the offending patch id; the decision rule for moving to pre-patched files (two servicing breaks in a release cycle) is recorded with it.
5. **S10 assertions A5/A6 and DEC-48:** record that A5/A6 describe the *relinked* glue and fail on any prebuilt glue (including 11.0.0's); either make `wasm-tools` a documented prerequisite (as DEC-48 already recommends) or give A5/A6 a second pattern for minified glue.
6. **`cfw-scan` allow list (S1 / spec ledger):** `contains` is source text and counts are per file, so both break across minifier shapes and versions (§8); proposed: allow entries are keyed by tested runtime version (or by a context hash), and the scan reports the runtime version it assumed.
7. **Supported runtime versions (§1/§2):** state that the patch set and assertions are validated for the listed `major.minor` only; .NET 10 packs were shown to work with the adapted set (hello, interop, in `cf dev`) but are not a supported target.

## 13. Reproduce

See `spikes/S11/README.md`. Short form: `node scripts/build-inputs.mjs && node scripts/run.mjs && node scripts/diff-metrics.mjs`, then the HelloWorker net10 publishes and `node scripts/functional-all.mjs`.
