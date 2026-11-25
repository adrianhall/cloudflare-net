// Local (workerd) Durable Object sharing: two DO instances in one `cf dev` process share one isolate, one .NET runtime and one
// linear memory. Each DO retains `mb` MiB in its own bucket; stats show the shared isolate id, the shared linear memory, and
// both buckets in the same static dictionary.
import { startDev } from "./lib.mjs";
import { writeResult } from "./results.mjs";
const MiB = 1048576;
const d = await startDev();
const out = [];
try {
  const rec = async (label, path) => {
    const r = await d.get(path);
    const j = r.json ?? {};
    const row = { label, status: r.status, who: j.who, isolate: j.isolateId, linearMB: j.linearBytes ? Math.round(j.linearBytes / MiB * 10) / 10 : undefined, heapMB: j.heapAfter !== undefined ? Math.round(j.heapAfter / MiB * 10) / 10 : j.managed ? Math.round(j.managed.managedHeapBytes / MiB * 10) / 10 : undefined, retained: j.managed?.retained, doInstancesInIsolate: j.doInstancesInIsolate, text: r.json ? undefined : r.text.slice(0, 200) };
    out.push(row);
    console.log(JSON.stringify(row));
  };
  await rec("worker stats", "/stats");
  await rec("DO a retain 20 MiB", "/do/a/alloc?kind=touch&n=20&size=1048576&retain=1");
  await rec("DO b retain 20 MiB", "/do/b/alloc?kind=touch&n=20&size=1048576&retain=1");
  await rec("DO a stats", "/do/a/stats");
  await rec("DO b stats", "/do/b/stats");
  await rec("DO a release", "/do/a/release");
  await rec("DO a collect", "/do/a/collect");
  await rec("DO b stats after a released+collected", "/do/b/stats");
  await rec("worker stats", "/stats");
} finally { await d.stop(); }
writeResult("local-do-sharing.json", { when: new Date().toISOString(), note: "cf dev (workerd): all instances of the DO class and the Worker share one isolate", rows: out });
