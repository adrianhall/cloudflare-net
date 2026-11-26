// Whitespace- and quote-tolerant versions of S10's glue assertions A5/A6, so they describe the Emscripten glue in BOTH shapes:
// the unminified relink output (what S10 wrote its patterns for) and the minified prebuilt glue shipped in the runtime pack (the DEC-48
// ICU / no-relink path, and every .NET 10 pack here). S10's own file is read-only for S11; the originals are
// spikes/S10/scripts/assert-runtime.mjs line 26 (A5: `Module['safeSetTimeout'] = safeSetTimeout;`; A6, line 28: the `safeSetTimeout` body). A7-A9 (lines 32-34, new in S10 4974ac6) are already quote- and whitespace-tolerant and are used as S10 wrote them.
// A1-A4 (runtime JS) are used as S10 wrote them.
export const ADAPTED_GLUE_ASSERTIONS = [
  {
    id: "A5-module-export", file: "dotnet.native.js", expected: 1,
    pattern: "Module\\[['\"]safeSetTimeout['\"]\\]\\s*=\\s*safeSetTimeout;",
    original: "Module\\['safeSetTimeout'\\] = safeSetTimeout;",
  },
  {
    id: "A6-safeSetTimeout-body", file: "dotnet.native.js", expected: 1,
    pattern: "var safeSetTimeout\\s*=\\s*\\(func,\\s*timeout\\)\\s*=>\\s*\\{\\s*runtimeKeepalivePush\\(\\);\\s*return setTimeout\\(\\(\\)\\s*=>\\s*\\{\\s*runtimeKeepalivePop\\(\\);\\s*callUserCallback\\(func\\);?",
    original: "var safeSetTimeout = \\(func, timeout\\) => \\{\\s*runtimeKeepalivePush\\(\\);\\s*return setTimeout\\(\\(\\) => \\{\\s*runtimeKeepalivePop\\(\\);\\s*callUserCallback\\(func\\);",
  },
];
