import { test } from "node:test";
import assert from "node:assert/strict";

process.env.CLOUDFLARE_API_TOKEN = "test-token-not-real";
const { cfApiList } = await import("../lib/cloudflare.mjs");

function stubFetch(handler) {
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const body = handler(Number(u.searchParams.get("page")), Number(u.searchParams.get("per_page")));
    return new Response(JSON.stringify({ success: true, ...body }), { status: 200 });
  };
}

test("follows result_info.total_pages and returns every item", async () => {
  const all = Array.from({ length: 7 }, (_, i) => ({ id: `item-${i}` }));
  stubFetch((page, per) => ({ result: all.slice((page - 1) * per, page * per), result_info: { page, per_page: per, total_pages: Math.ceil(all.length / per) } }));
  const r = await cfApiList("/x", { perPage: 3 });
  assert.equal(r.items.length, 7);
  assert.equal(r.pages, 3);
});

test("without result_info it keeps going while pages are full", async () => {
  const all = Array.from({ length: 5 }, (_, i) => ({ id: `item-${i}` }));
  stubFetch((page, per) => ({ result: all.slice((page - 1) * per, page * per) }));
  const r = await cfApiList("/x", { perPage: 2 });
  assert.equal(r.items.length, 5);
});

test("an endpoint that ignores paging does not loop forever or duplicate items", async () => {
  stubFetch(() => ({ result: [{ id: "a" }, { id: "b" }] }));
  const r = await cfApiList("/x", { perPage: 2 });
  assert.equal(r.items.length, 2);
});

test("a failing page fails the whole listing (no partial 'gone')", async () => {
  globalThis.fetch = async (url) => {
    const page = Number(new URL(url).searchParams.get("page"));
    return page === 1
      ? new Response(JSON.stringify({ success: true, result: [{ id: "a" }], result_info: { total_pages: 2 } }), { status: 200 })
      : new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: "boom" }] }), { status: 500 });
  };
  await assert.rejects(cfApiList("/x", { perPage: 1 }), /HTTP 500/);
});
