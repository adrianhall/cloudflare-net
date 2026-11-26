// Build-time assertions on the staged .NET runtime (DEC-64 style: fail the build, not the request).
// The S10 host hooks `Module.safeSetTimeout`, the Emscripten function dotnet.runtime.js calls for both of Mono's scheduling paths, and tells them
// apart by the callback's name. This script checks that layout in the staged files, with exact match counts, so a runtime upgrade that changes it
// stops the build ("CFW2011"-class failure) instead of silently mis-classifying at run time.
// Usage: node scripts/assert-runtime.mjs [worker/dotnet]
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "worker/dotnet";
const failures = [];
function expect(file, id, pattern, expected) {
  const text = readFileSync(join(dir, file), "utf8");
  const count = [...text.matchAll(new RegExp(pattern, "g"))].length;
  if (count !== expected) failures.push(`${id} (${file}): expected ${expected} match(es) of /${pattern}/, found ${count}`);
}

// A1: the timer callback is a named function (the host classifies by `func.name === "mono_wasm_schedule_timer_tick"`).
expect("dotnet.runtime.js", "A1-timer-tick-function", "function mono_wasm_schedule_timer_tick\\(\\)\\{", 1);
// A2: it is passed to Module.safeSetTimeout exactly once (the single native timer slot).
expect("dotnet.runtime.js", "A2-timer-slot", "\\w+=\\w+\\.safeSetTimeout\\(mono_wasm_schedule_timer_tick,\\w+\\)", 1);
// A3: the background job is one zero-delay safeSetTimeout guarded by a flag (`Sa||(Sa=Qe.safeSetTimeout(xa,0))`).
expect("dotnet.runtime.js", "A3-background-flag", "\\w+\\|\\|\\(\\w+=\\w+\\.safeSetTimeout\\(\\w+,0\\)\\)", 1);
// A4: no other safeSetTimeout call site except the WebSocket close path (an unnamed arrow with delay 0): three call sites in total.
expect("dotnet.runtime.js", "A4-safeSetTimeout-sites", "\\.safeSetTimeout\\(", 3);
// A5: the Emscripten glue exports the hook the host replaces.
expect("dotnet.native.js", "A5-module-export", "Module\\['safeSetTimeout'\\] = safeSetTimeout;", 1);
// A6: the glue's safeSetTimeout keeps the runtime alive and runs the callback as a user callback (semantics the host copies in `ctx` mode).
expect("dotnet.native.js", "A6-safeSetTimeout-body", "var safeSetTimeout = \\(func, timeout\\) => \\{\\s*runtimeKeepalivePush\\(\\);\\s*return setTimeout\\(\\(\\) => \\{\\s*runtimeKeepalivePop\\(\\);\\s*callUserCallback\\(func\\);", 1);

// A7-A9: the host also wraps the keepalive counter and calls the glue's exit check for the callbacks it fires itself (fallback entries). Quote- and whitespace-tolerant: the 10.x glue is
// pretty-printed with single quotes, the 11.0.0 relinked glue is minified with double quotes. The host throws at install when one is missing (no silent skip of `maybeExit`).
expect("dotnet.native.js", "A7-keepalive-push-export", "Module\\[['\"]runtimeKeepalivePush['\"]\\]\\s*=\\s*runtimeKeepalivePush;", 1);
expect("dotnet.native.js", "A8-keepalive-pop-export", "Module\\[['\"]runtimeKeepalivePop['\"]\\]\\s*=\\s*runtimeKeepalivePop;", 1);
expect("dotnet.native.js", "A9-maybeExit-export", "Module\\[['\"]maybeExit['\"]\\]\\s*=\\s*maybeExit;", 1);

if (failures.length) {
  console.error(`CFW2011-class failure: the staged runtime no longer has the layout the S10 scheduler hook depends on:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("assert-runtime: OK (9 assertions on the staged runtime)");
