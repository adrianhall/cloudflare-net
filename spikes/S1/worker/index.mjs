import { ensureRuntime } from "./host.mjs";

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.pathname !== "/") {
      return new Response("Not found", { status: 404 });
    }
    const { exports } = await ensureRuntime();
    const body = exports.Hello.Greet(url.searchParams.get("name") ?? "workerd");
    return new Response(body + "\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
  },
};
