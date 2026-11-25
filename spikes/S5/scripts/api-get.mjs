// Read-only helper: node scripts/api-get.mjs <path-after-/accounts/<id>>  e.g. workers/scripts/cfnet-s5/schedules
import { accountId, cfApi } from "@cfnet/spikes-shared/lib/cloudflare.mjs";
import { loadRepoEnv } from "@cfnet/spikes-shared/lib/spike.mjs";
loadRepoEnv();
console.log(JSON.stringify(await cfApi("GET", `/accounts/${accountId()}/${process.argv[2]}`), null, 2));
