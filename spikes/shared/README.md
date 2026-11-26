# spikes/shared: deploy, Access and request harness

Reusable by every spike (S1, S2, S3, S5, S8, S9). One npm workspace (`spikes/package.json`). `spikes/.npmrc` sets `install-strategy=linked`; it was committed by the user (`fa56b7a`) because Safety Net blocks agents from staging `.npmrc` files. The linked strategy keeps Wrangler in `spikes/S1/node_modules`, where `cf` looks for it (hoisting makes `cf dev` fail with "wrangler is declared … but is not installed"). Fallback if the file is absent: `cd spikes && npm install --install-strategy=linked`.

## Why Access is part of every deploy

A Worker published on a hostname with no Access application of its own falls under the account's default Access app/policy (deny all) and answers **error 1050**. `spike deploy` therefore creates/reconciles the Access application and policies **first**, then deploys the Worker, and finally checks that:

1. an unauthenticated request is stopped by *our* Access app (302 to the team's `cloudflareaccess.com` login), and
2. a request carrying the service token reaches the Worker (200).

## Hostname scheme: custom domain `<worker>.<CLOUDFLARE_DOMAIN>`

Workers are served on `https://cfnet-<spike>.<CLOUDFLARE_DOMAIN>` (a Workers custom domain on the zone in `CLOUDFLARE_ZONE_ID`; `cf deploy` creates the DNS record and certificate from `domains: [...]` in `cloudflare.config.ts`). `workersDev: false` and `previewUrls: false` so the Worker is never reachable outside Access.

Why not `workers.dev`: the account does have a workers.dev subdomain, but an Access self-hosted application for a workers.dev name needs the Workers-specific "Cloudflare Access" toggle and cannot be managed as an ordinary Access application by `cf-access-policy`; a hostname in our own zone is a plain self-hosted app and fully declarative.

Note: a brand-new hostname is often negatively cached by the local resolver for minutes (curl exit 6 although `dig` works). The harness resolves through 1.1.1.1 and pins the address with `curl --resolve`; if 1.1.1.1 has no answer yet it borrows the address of another Workers custom domain in the account (listed via the API). That works because zone-proxied hostnames are routed by SNI/Host; pinning to an unrelated Cloudflare address (e.g. cloudflare.com's) fails with error 1034.

## Commands (run from a spike dir, e.g. `spikes/S1`; `npm i` once in `spikes/`)

| Command | What it does |
|---|---|
| `npx spike deploy [dir] [--rotate-token] [--skip-smoke]` | ensure service token `cfnet-spikes` -> `cf-access-policy apply` -> `cf deploy` -> smoke checks |
| `npx spike teardown [dir]` | `cf workers delete <worker> --force` -> `cf-access-policy remove` -> verifies by name that the Worker, custom domain, Access app and policies are gone. The shared service token stays. |
| `npx spike req [dir] [--noauth] [--path /x] [-X POST] [-i]` | request with `CF-Access-Client-Id/Secret` (via curl `-H @file`) |
| `npx spike verify [dir]` | read-only: lists Workers, Access apps, Access policies and Workers custom domains completely (following pages) and reports whether this spike's resources exist; exit 1 if any does. `teardown` ends with the same check. |
| `npx spike url [dir]` | prints the spike's URL |
| `cfw-scan <dir...> [--allow-file f.json]` | scans built JS for runtime-codegen constructs (`eval`, `new Function`, `WebAssembly.compile/Module/instantiate(bytes)`, `compileStreaming`, non-literal `import()`...), prints `file:line:col`; reviewed findings are listed in an allow file with a reason **and a pinned `count`** (a second site of the same kind, or a vanished one, fails the scan); comments are blanked by a tokenizer, and a file the tokenizer cannot follow is reported as `scan-error` |

For hyperfine / curl directly:

```sh
curl -H @spikes/.secrets/access-headers.txt https://cfnet-s1.<domain>/
hyperfine --warmup 3 "curl -s -o /dev/null -H @spikes/.secrets/access-headers.txt https://cfnet-s1.<domain>/"
```

## Tests

`cd spikes/shared && npm test` runs the unit tests for `cfw-scan` (comment/string/regex/template handling) and the paginated listing helper (stubbed API; no credentials needed).

## Side-by-side variants (`SPIKE_WORKER`)

Set `SPIKE_WORKER=cfnet-<spike>-<variant>` to deploy/tear down a variant of a spike under its own Worker name, hostname, Access app and policies (`cfnet-s1-debug`, `cfnet-s1-debug-admin`, `cfnet-s1-debug-service`). The spike's `cloudflare.config.ts` and `access.config.ts` call `spikeWorkerName("cfnet-<spike>")` to honour it. Teardown verifies exactly `<worker>-admin` and `<worker>-service`, never a prefix.

## A spike directory provides

- `spike.json`: `{ "worker": "cfnet-<spike>", "smokePath": "/" }` (`worker` must match `cfnet-[a-z0-9-]+`; `smokePath` is optional, the URL path the deploy smoke check requests and expects 200 on)
- `cloudflare.config.ts`: `name`, `domains: [spikeHostname(NAME)]` (from `@cfnet/spikes-shared/lib/spike.mjs`), `workersDev: false`
- `access.config.ts`: `export default spikeAccessConfig("cfnet-<spike>")` (from `lib/access.mjs`)

Resources per spike: Worker `cfnet-<spike>`, Access app `cfnet-<spike>`, policies `cfnet-<spike>-service` (non_identity, the `cfnet-spikes` token, precedence 1) and `cfnet-<spike>-admin` (allow `ADMIN_EMAIL`, precedence 2). The harness only ever touches these names.

## Tooling facts (observed 2026-11-25)

- **Access reconciliation: `cf-access-policy` from `@adrianhall/cloudflare-toolkit` 2.8.0.** Its `cf` peer range is `>=0.6.0 <2 || >=1.0.0-0 <2`, so `cf@1.0.0-rc.5` (installed locally in `spikes/shared`) satisfies it; no fallback to raw REST was needed for apps/policies. It authenticates with the repo `.env` (`--env-file`).
- **Service token: the repo `.env` API token is used first (it has "Access: Service Tokens Edit"); the developer's `cf auth login` OAuth profile is only a fallback when the API answers 403.** `lib/service-token.mjs` lists/creates/deletes through the Access service-tokens API (`withOAuthFallback`); on 403 (an older token without that permission: 403 / code 1010 on create, empty list on read) it shells out to `cf ... --profile default` from outside the repo so `.env` is not picked up. Listing was verified read-only with the `.env` token (HTTP 200, `cfnet-spikes` found); create and delete through the API are implemented but were not exercised (nothing was created, rotated or deleted).
- `cf-access-policy` requires the application's `domain` to appear in `destinations` (we pass the bare hostname, covering all paths).
- `.secrets/` (service-token.json, access-headers.txt; mode 0600) is git-ignored; nothing prints the client secret.

## Measurement helpers (`lib/measure.mjs`, added in S2-A)

`resolveHost` (public resolvers 1.1.1.1, 8.8.8.8, 9.9.9.9, then a sibling custom domain; 1.1.1.1 alone served a stale NXDOMAIN for a new hostname while 8.8.8.8 answered), `timedCurl` (service-token request with curl timings: connect, TLS, TTFB, total, `cf-ray`), `queryInvocationEvents` (Workers Logs telemetry API: CPU time and wall time per invocation; the repo `.env` token has the read permission), `matchRunEvents`, `percentile`/`summarize`. `spike req`/`deploy` now resolve through `resolveHost`. Unit tests: `test/measure.test.mjs`.

Follow-up (not implemented): `spike teardown` does not delete Queues, Workflows or queue consumers; `cf workers delete` fails with 10064 while a queue consumer exists.
