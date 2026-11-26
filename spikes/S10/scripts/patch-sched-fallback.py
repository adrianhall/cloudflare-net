#!/usr/bin/env python3
"""Round-3 C2 fix, applied to a spike directory (the source or a deploy copy):  python3 scripts/patch-sched-fallback.py <dir>
When Mono arms a timeout from a continuation that belongs to no request context (performance.now() reads 0 there), workerd refuses the real setTimeout and the call
throws inside Mono's scheduling path; Mono's own 'background job pending' state is then stranded and every later async continuation hangs (workerd cancels those requests as
hung: error code 1101). The patch catches the throw, records it (flight recorder + incident `sched-error`), and (SCHEDFB=1, default) stores the entry with a fake handle that
`rescueOverdue` fires at once from a live context; SCHEDFB=0 records and rethrows (diagnosis only). Idempotent: refuses to patch twice."""
import sys
d = sys.argv[1]
def edit(path, pairs):
    s = open(path).read()
    for a, b in pairs:
        if b in s:
            continue  # this pair is already applied
        assert s.count(a) == 1, (path, s.count(a), a[:80])
        s = s.replace(a, b)
    open(path, "w").write(s)

edit(d + "/worker/host.mjs", [
("""      const handle = origSet(() => {
        lastMonoActivity = performance.now();
        rec("m-fire", { kind, owner });
        const snap = trace.on && kind === "timer" ? awaitingSnapshot() : null; // measured now, with the firing entry still counted
        monoEntries.delete(handle);
        log("fire", { kind, owner, runs: owner, ...(snap ? { awaiting: snap } : {}) });
        withCurrent(owner, func);
      }, ms);
      monoEntries.set(handle, { kind, owner, func, due: performance.now() + ms });
      return handle;""",
"""      let handle;
      let fake = false;
      const onFire = () => {
        lastMonoActivity = performance.now();
        rec("m-fire", { kind, owner });
        const snap = trace.on && kind === "timer" ? awaitingSnapshot() : null; // measured now, with the firing entry still counted
        monoEntries.delete(handle);
        log("fire", { kind, owner, runs: owner, ...(snap ? { awaiting: snap } : {}) });
        withCurrent(owner, func);
      };
      try {
        handle = origSet(onFire, ms);
      } catch (err) {
        // A timeout armed from a continuation that belongs to no request (performance.now() = 0 there): workerd refuses it. Mono thinks it scheduled one.
        rec("m-sched-error", { kind, ms, owner, nowIs: performance.now(), err: String(err?.message ?? err).slice(0, 200) });
        incident("sched-error", { kind, err: String(err?.message ?? err).slice(0, 200) });
        lockState.stats.schedErrors = (lockState.stats.schedErrors ?? 0) + 1;
        if (!schedFallback) throw err;
        handle = `S10fake${++fakeHandles}`;
        fake = true;
      }
      monoEntries.set(handle, { kind, owner, func, due: performance.now() + ms, fake, run: onFire });
      return handle;"""),
("export function ensureRuntime(mode, traceOn) {", "let schedFallback = true;\nlet fakeHandles = 0;\nexport function setSchedFallback(on) {\n  schedFallback = on !== false;\n}\nexport function ensureRuntime(mode, traceOn) {"),
("    if (now - e.due < lockCfg.overdueMs) continue;", "    if (now - e.due < (e.fake ? 0 : lockCfg.overdueMs)) continue; // a fake entry (the real timeout was refused) is run at once from a live context"),
("      withCurrent(\"rescue\", e.func);", "      if (e.fake) e.run();\n      else withCurrent(\"rescue\", e.func);"),
("export async function run({ mode, traceOn, ctxLike, id, isAsync, call, signal, cfg, info, recycle, zombie }) {", "export async function run({ mode, traceOn, ctxLike, id, isAsync, call, signal, cfg, info, recycle, zombie, schedFallback: fb }) {\n  setSchedFallback(fb);"),
("    if (e) {\n      lastMonoActivity = performance.now();\n      monoEntries.delete(h);", "    if (e) {\n      lastMonoActivity = performance.now();\n      monoEntries.delete(h);\n      if (e.fake) return;"),
# the holder's own heartbeat (a live context, every 5 ms) also rescues: a fake entry armed during the HOLDER's call must not wait for a waiter's poll or the linger
("    const now = performance.now();\n    if (now - holder.seen > GAP_MS) rec(\"hb-gap\", { holder: holder.id, gapMs: Math.round(now - holder.seen) });\n    holder.seen = now;", "    const now = performance.now();\n    if (now - holder.seen > GAP_MS) rec(\"hb-gap\", { holder: holder.id, gapMs: Math.round(now - holder.seen) });\n    holder.seen = now;\n    rescueOverdue();"),
])
edit(d + "/worker/index.mjs", [("    recycle: env.RECYCLE === \"1\",\n    zombie: extra.zombie,", "    recycle: env.RECYCLE === \"1\",\n    schedFallback: env.SCHEDFB !== \"0\",\n    zombie: extra.zombie,")])
edit(d + "/cloudflare.config.ts", [("      RECYCLE: bindings.text(process.env.S10_RECYCLE ?? \"0\"),", "      RECYCLE: bindings.text(process.env.S10_RECYCLE ?? \"0\"),\n      // S10_SCHEDFB=0: record a refused Mono timeout and rethrow (diagnosis); default 1: fall back to a fake entry that a live context fires (C2 fix)\n      SCHEDFB: bindings.text(process.env.S10_SCHEDFB ?? \"1\"),")])
print("patched", d)
