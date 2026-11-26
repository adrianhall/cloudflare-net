using System.Net;
using Cloudflare.Workers;

namespace Cloudflare.Workers.Tests;

/// <summary>Handlers whose generated router UT-HTTP-ROUTE exercises through the real entry points.</summary>
public class TestHandlers
{
    public static int Constructed;

    public TestHandlers() => Constructed++;

    [CloudflareWorker("Root")]
    public WorkerResponse Root([HttpRoute("GET", "")] WorkerRequest req) => Text(req, "root");

    [CloudflareWorker("Hello")]
    public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name) => Text(req, "hello " + name);

    [CloudflareWorker("HelloSpecial")]
    public WorkerResponse HelloSpecial([HttpRoute("GET", "hello/special")] WorkerRequest req) => Text(req, "special");

    [CloudflareWorker("PostHello")]
    public WorkerResponse PostHello([HttpRoute("POST", "hello/{name}")] WorkerRequest req, string name) => Text(req, "posted " + name);

    [CloudflareWorker("IntRoute")]
    public WorkerResponse IntRoute([HttpRoute("GET", "int/{n:int}")] WorkerRequest req, int n) => Text(req, "int " + (n + 1));

    [CloudflareWorker("LongRoute")]
    public WorkerResponse LongRoute([HttpRoute("GET", "long/{n:long}")] WorkerRequest req, long n) => Text(req, "long " + (n + 1));

    [CloudflareWorker("GuidRoute")]
    public WorkerResponse GuidRoute([HttpRoute("GET", "guid/{id:guid}")] WorkerRequest req, Guid id) => Text(req, "guid " + id.ToString("N"));

    [CloudflareWorker("BoolRoute")]
    public WorkerResponse BoolRoute([HttpRoute("GET", "bool/{flag:bool}")] WorkerRequest req, bool flag) => Text(req, "bool " + (!flag));

    [CloudflareWorker("AlphaRoute")]
    public WorkerResponse AlphaRoute([HttpRoute("GET", "alpha/{word:alpha}")] WorkerRequest req, string word) => Text(req, "alpha " + word);

    [CloudflareWorker("LengthRoute")]
    public WorkerResponse LengthRoute([HttpRoute("GET", "len/{code:minlength(2):maxlength(4)}")] WorkerRequest req, string code) => Text(req, "len " + code);

    [CloudflareWorker("OptionalRoute")]
    public WorkerResponse OptionalRoute([HttpRoute("GET", "opt/{id:int?}")] WorkerRequest req, int? id) => Text(req, "opt " + (id?.ToString() ?? "none"));

    [CloudflareWorker("CatchAll")]
    public WorkerResponse CatchAll([HttpRoute("GET", "files/{*path}")] WorkerRequest req, string path) => Text(req, "files [" + path + "]");

    [CloudflareWorker("TwoMethods")]
    public WorkerResponse TwoMethods([HttpRoute("PUT", "multi")][HttpRoute("DELETE", "multi")] WorkerRequest req) => Text(req, "multi " + req.Method);

    [CloudflareWorker("Context")]
    public WorkerResponse WithContext([HttpRoute("GET", "ctx")] WorkerRequest req, WorkerContext ctx, CancellationToken token) =>
        Text(req, $"ctx {ctx.IsHttp} {ctx.InvocationId.StartsWith("inv-")} {token.CanBeCanceled}");

    [CloudflareWorker("Query")]
    public WorkerResponse QueryRoute([HttpRoute("GET", "q")] WorkerRequest req) => Text(req, "q " + req.Query["a"] + "|" + string.Join(",", req.Query.GetValues("b")));

    [CloudflareWorker("Echo")]
    public async Task<WorkerResponse> Echo([HttpRoute("POST", "echo")] WorkerRequest req)
    {
        var body = await req.ReadAsStringAsync();
        await Task.Yield();
        return Text(req, "echo " + body);
    }

    [CloudflareWorker("Boom")]
    public WorkerResponse Boom([HttpRoute("GET", "boom")] WorkerRequest req) => throw new InvalidOperationException("secret detail that must not leak");

    [CloudflareWorker("BoomAsync")]
    public async Task<WorkerResponse> BoomAsync([HttpRoute("GET", "boom-async")] WorkerRequest req)
    {
        await Task.Yield();
        throw new InvalidOperationException("secret detail that must not leak");
    }

    [CloudflareWorker("NoContent")]
    public void NoContent([HttpRoute("DELETE", "gone")] WorkerRequest req)
    {
    }

    [CloudflareWorker("NoContentAsync")]
    public async Task NoContentAsync([HttpRoute("DELETE", "gone-async")] WorkerRequest req) => await Task.Yield();

    [CloudflareWorker("ValueTask")]
    public ValueTask<WorkerResponse> ValueTaskRoute([HttpRoute("GET", "vt")] WorkerRequest req) => new(Text(req, "vt"));

    private static WorkerResponse Text(WorkerRequest req, string text)
    {
        var response = req.CreateResponse(HttpStatusCode.OK);
        response.WriteString(text);
        return response;
    }
}

/// <summary>A handler class that takes the context in its constructor, and a static handler.</summary>
public class ContextConstructed(WorkerContext context)
{
    [CloudflareWorker("CtorContext")]
    public WorkerResponse Get([HttpRoute("GET", "ctor")] WorkerRequest req)
    {
        var response = req.CreateResponse(HttpStatusCode.OK);
        response.WriteString("ctor " + context.IsHttp);
        return response;
    }

    [CloudflareWorker("Static")]
    public static WorkerResponse Static([HttpRoute("GET", "static/{id:int}")] WorkerRequest req, int id)
    {
        var response = req.CreateResponse(HttpStatusCode.OK);
        response.WriteString("static " + id);
        return response;
    }
}
