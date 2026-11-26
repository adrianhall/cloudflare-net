import { test } from "node:test";
import assert from "node:assert/strict";

process.env.CLOUDFLARE_API_TOKEN = "test-token-not-real";
const { withOAuthFallback } = await import("../lib/service-token.mjs");

test("uses the API result when the call works (OAuth is not touched)", async () => {
  let oauthCalls = 0;
  const r = await withOAuthFallback(async () => "api", () => (oauthCalls++, "oauth"));
  assert.equal(r, "api");
  assert.equal(oauthCalls, 0);
});

test("falls back to OAuth only on HTTP 403", async () => {
  const r = await withOAuthFallback(async () => { throw new Error("POST /accounts/x/access/service_tokens -> HTTP 403 1010: nope"); }, () => "oauth");
  assert.equal(r, "oauth");
});

test("other API errors are rethrown, not masked by the fallback", async () => {
  await assert.rejects(withOAuthFallback(async () => { throw new Error("GET /x -> HTTP 500 boom"); }, () => "oauth"), /HTTP 500/);
  await assert.rejects(withOAuthFallback(async () => { throw new Error("network down"); }, () => "oauth"), /network down/);
});
