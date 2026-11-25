// Prefixes each stdin line with elapsed seconds since start (so deploy logs show where time goes). Usage: cmd 2>&1 | node scripts/ts.mjs
import { createInterface } from "node:readline";
const t0 = Date.now();
for await (const line of createInterface({ input: process.stdin })) console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${line}`);
