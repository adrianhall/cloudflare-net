// Stages spikes/S1's worker from each runtime version's HelloWorker publish with (a) S1's original patch set, (b) the adapted
// set, (c) the adapted set with the original P2, and probes the result in `cf dev` (private port). Finally restores S1's
// default staging. Local only. Results: results/functional.json
//   (prerequisite: S1 publishes under spikes/S1/dotnet/out/net10-10-0-14, net10-10-0-9 and dotnet/bin/Release/net11.0/publish; see README)
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FILE_PATCHES as ORIGINAL } from "../../S1/scripts/patches.mjs";
import { ROOT, sanitize } from "./lib.mjs";
import { lintPatches } from "./lint.mjs";

const s1 = join(ROOT, "../S1");
const sets = { original: [], adapted: ["--patches", "../S11/scripts/adapted.mjs"], "adapted-with-original-P2": ["--patches", "../S11/scripts/mixed-original-p2.mjs"] };
const versions = {
  "10.0.9": ["--publish-dir", "dotnet/out/net10-10-0-9"],
  "10.0.14": ["--publish-dir", "dotnet/out/net10-10-0-14"],
  "11.0.0": ["--config", "Release"],
};
// The capture lint is static: it judges each patch set without a runtime pack or a run.
const sets_ = { original: ORIGINAL, adapted: (await import("./adapted.mjs")).FILE_PATCHES, "adapted-with-original-P2": (await import("./mixed-original-p2.mjs")).FILE_PATCHES };
const lintFailures = Object.fromEntries(Object.entries(sets_).map(([k, list]) => [k, lintPatches(list).filter((l) => l.status === "FAIL").map((l) => `${l.id} [${l.hardCoded}]`)]));
const results = [];
for (const [v, pubArgs] of Object.entries(versions)) {
  for (const [setName, setArgs] of Object.entries(sets)) {
    const st = spawnSync("node", ["scripts/stage.mjs", ...pubArgs, ...setArgs], { cwd: s1, encoding: "utf8", env: { ...process.env, S11_RUNTIME_VERSION: v } });
    const row = { version: v, patchSet: setName, captureLintFailures: lintFailures[setName], stageExit: st.status, stageError: st.status === 0 ? null : (st.stderr.split("\n").find((l) => /^Error:/.test(l)) ?? st.stderr.slice(-200)).trim() };
    if (st.status === 0) {
      const fn = spawnSync("node", [join(ROOT, "scripts/functional.mjs"), `${v} + ${setName}`], { encoding: "utf8" });
      try { Object.assign(row, { probe: JSON.parse(fn.stdout) }); } catch { row.probe = { error: fn.stdout.slice(0, 300) + fn.stderr.slice(0, 300) }; }
    }
    results.push(row);
    console.log(`${v} / ${setName}: stage exit ${row.stageExit}${row.stageError ? " (" + row.stageError + ")" : ""}${row.probe ? `, hello ${row.probe.hello?.status ?? "-"}, asyncImport ${row.probe.asyncImport?.status ?? "-"}` : ""}`);
  }
}
// restore S1's default staging
const back = spawnSync("node", ["scripts/stage.mjs", "--config", "Release"], { cwd: s1, encoding: "utf8" });
console.log(`restored S1 default staging: exit ${back.status}`);
writeFileSync(join(ROOT, "results/functional.json"), sanitize(JSON.stringify(results, null, 2)) + "\n");
