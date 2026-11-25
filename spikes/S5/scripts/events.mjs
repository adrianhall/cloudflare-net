// Workers Logs invocation events for a Worker: node scripts/events.mjs <service> [minutes=30] [--out file]
// Prints a table of (eventType, executionModel, outcome) counts and the newest events; optional JSON dump.
import { writeFileSync } from "node:fs";
import { queryInvocationEvents } from "@cfnet/spikes-shared/lib/measure.mjs";
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
loadRepoEnv();
const service = process.argv[2];
const minutes = Number(process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : 30);
const now = Date.now();
const ev = await queryInvocationEvents(service, now - minutes * 60000, now);
const tally = {};
for (const e of ev) { const k = `${e.eventType}/${e.executionModel}/${e.outcome}`; tally[k] = (tally[k] ?? 0) + 1; }
console.log(`${ev.length} events in ${minutes} min`, tally);
for (const e of ev.slice(0, 12)) console.log(new Date(e.timestamp).toISOString(), e.eventType, e.executionModel, e.outcome, `cpu=${e.cpuTimeMs} wall=${e.wallTimeMs}`);
const i = process.argv.indexOf("--out");
if (i > 0) writeFileSync(process.argv[i + 1], JSON.stringify(ev, null, 2));
