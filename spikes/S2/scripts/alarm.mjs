// DO alarm() + timer pump: for each pump variant, `--instances` fresh DO instances each arm `--n` alarms in a row; every
// alarm() runs an async C# call (Task.Delay) with no awaited I/O after it returns. The response lists, per alarm, the
// C# counter value and the isolate id; Workers Logs alarm events give CPU/wall per alarm.
//   node scripts/alarm.mjs [--instances 3] [--n 4] [--pumps none,await]      (build and deploy first)
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { loadRepoEnv, spikeHostname, spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";
import { queryInvocationEvents, resolveHost, timedCurl } from "@cfnet/spikes-shared/lib/measure.mjs";

loadRepoEnv();
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(`--${k}`) ? argv[argv.indexOf(`--${k}`) + 1] : d);
const instances = Number(opt("instances", 3));
const n = Number(opt("n", 4));
const pumps = opt("pumps", "none,await").split(",");
const worker = spikeWorkerName("cfnet-s2");
const host = spikeHostname(worker);
const ip = await resolveHost(host);
const startedAt = Date.now();
const stamp = Date.now().toString(36);
const runs = [];
for (const pump of pumps) {
  for (let i = 1; i <= instances; i++) {
    const name = `alarm-${pump}-${stamp}-${i}`;
    const r = timedCurl(host, ip, `/alarm?rid=${name}&name=${name}&n=${n}&pump=${pump}`, { maxTimeSec: 60 });
    const json = JSON.parse(r.body);
    const log = json.state?.log ?? [];
    const run = { pump, instance: i, doId: json.started?.doId, isolateAtStart: json.started?.isolate, alarmsCompleted: log.length, alarmLog: log, sameIsolate: log.every((l) => l.isolate === json.started?.isolate), values: log.map((l) => l.value) };
    runs.push(run);
    console.log(`pump=${pump} instance ${i}: ${log.length}/${n} alarms completed, isolate ${json.started?.isolate} (all alarms in it: ${run.sameIsolate}), counter values [${run.values}]`);
  }
}
let events = [];
for (let a = 0; a < 12; a++) {
  events = await queryInvocationEvents(worker, startedAt - 60_000, Date.now() + 60_000);
  if (runs.every((r) => events.filter((e) => e.durableObjectId === r.doId && e.eventType === "alarm").length >= r.alarmsCompleted)) break;
  await sleep(15_000);
}
for (const r of runs) r.platformAlarmEvents = events.filter((e) => e.durableObjectId === r.doId && e.eventType === "alarm").sort((a, b) => a.timestamp - b.timestamp).map((e) => ({ cpuTimeMs: e.cpuTimeMs, wallTimeMs: e.wallTimeMs, outcome: e.outcome }));
writeFileSync("results/alarm.json", JSON.stringify({ worker, generatedAt: new Date().toISOString(), n, runs }, null, 1) + "\n");
for (const r of runs) console.log(`pump=${r.pump} #${r.instance} platform alarm events: ${JSON.stringify(r.platformAlarmEvents)}`);
