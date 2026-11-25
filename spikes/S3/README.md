# Spike S3: project shape (DEC-14)

Results: `specs/spike-s3-result.md`. Run everything from a clean state: `cd spikes/S3 && node scripts/run-all.mjs`
(needs `wasm-tools`, network for xunit, and `spikes/` `npm install` for `cf`; uses S1's stager and host shim read-only).

- `sdk/Cloudflare.Workers.Sdk/`: wrapper MSBuild SDK prototype; `node scripts/pack-sdk.mjs` packs it into `feed/` (git-ignored).
- `candidate-a/`: single Worker project + xUnit v3 project referencing the Exe. `candidate-b/`: `Orders.Core` + thin `Orders.Worker`.
- `scripts/serve-probe.mjs <name> <publish-dir>`: stage with S1's `stage.mjs`, serve with `cf dev`, probe `GET /`.
- `.vscode/` in each candidate: attach-to-unit-tests assets (template content).
