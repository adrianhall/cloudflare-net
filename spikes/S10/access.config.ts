import { spikeAccessConfig } from "@cfnet/spikes-shared/lib/access.mjs";
import { spikeWorkerName } from "@cfnet/spikes-shared/lib/spike.mjs";

export default spikeAccessConfig(spikeWorkerName("cfnet-s10"));
