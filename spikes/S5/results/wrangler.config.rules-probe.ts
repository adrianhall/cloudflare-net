// Probe: a hand-written wrangler.config.ts at the project root is read by `cf build`.
// With this file, System.Console.bin became type "text" in worker.config.json (default would be "data").
import { defineWranglerConfig } from "wrangler/experimental-config";
export default defineWranglerConfig({
  rules: [{ type: "Text", globs: ["**/System.Console.bin"] }],
});
