// Patch set used to demonstrate the P2 silent break: every adapted patch, except P2 which is S1's ORIGINAL (hard-coded `o`).
// Its count matches on 10.x, so S1's strict stage step would not stop; the runtime then fails at first request.
import { FILE_PATCHES as BASE } from "../../S1/scripts/patches.mjs";
import { FILE_PATCHES as ADAPTED } from "./adapted.mjs";
const original = BASE.find((p) => p.id === "P2-native-wasm-is-module");
export const FILE_PATCHES = ADAPTED.map((p) => (p.id === original.id ? original : p));
