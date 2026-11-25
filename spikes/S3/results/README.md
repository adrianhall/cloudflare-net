# S3 results (tracked evidence)

- `run-all.log`: output of `node scripts/run-all.mjs` (clean build, `dotnet test` for both candidates, all publish paths,
  `cf dev` probes, SDK guards, `PublishRuntimeIdentifier` probes, `--no-build`/`--no-restore`, VS Code debug-wait timing).
  Each step shows the trimmed tail of its output; the SUMMARY at the end lists `ok`/`FAIL` per step. Absolute paths are
  replaced by `<S3>`, `~` and `<tmp>`; durations are masked. The script exits non-zero if any step is not as expected.
- `linux-docker.log`: output of `node scripts/linux-docker.mjs` (candidate A in `mcr.microsoft.com/dotnet/sdk:11.0`, Ubuntu aarch64):
  `dotnet test` passes; the publish step could not reach nuget.org from the container (TLS proxy), see `specs/spike-s3-result.md` §6.

Regenerate: `cd spikes/S3 && node scripts/run-all.mjs` (needs `wasm-tools`, network for xunit and `cf`), and `node scripts/linux-docker.mjs`.
