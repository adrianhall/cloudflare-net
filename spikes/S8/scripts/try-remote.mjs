import { makeRemote } from "./remote.mjs";
const r = await makeRemote();
for (const p of process.argv.slice(2)) {
  const x = await r.get(p);
  console.log(p, "->", x.status, "isolate", x.isolateHeader, x.totalMs + "ms", "ct", x.contentType, "ray", x.cfRay, "\n  ", (x.text ?? "").slice(0, 700).replace(/\n/g, " "));
}
