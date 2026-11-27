using System.Net;
using Cloudflare.Workers.Http;

namespace ServicesApp;

/// <summary>The target routes (what a bound Worker serves) and the relay routes that reach them through the service binding.</summary>
public class ServiceHandlers(Env env)
{
    /// <summary>GET /hello/{name}: the target of the relays.</summary>
    [CloudflareWorker("Hello")]
    public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.Headers.Set("x-served-by", "services");
        res.WriteString($"Hello, {name}!");
        return res;
    }

    /// <summary>POST /echo: answers the body, upper-cased, with the request's x-trace header.</summary>
    [CloudflareWorker("Echo")]
    public async Task<WorkerResponse> Echo([HttpRoute("POST", "echo")] WorkerRequest req)
    {
        var body = await req.ReadAsStringAsync();
        var res = req.CreateResponse(HttpStatusCode.OK);
        if (req.Headers["x-trace"] is { } trace) res.Headers.Set("x-trace", trace);
        res.WriteString(body.ToUpperInvariant());
        return res;
    }

    /// <summary>GET /missing-target: 404 with a body, to show a non-200 passes through a service call.</summary>
    [CloudflareWorker("Teapot")]
    public WorkerResponse Teapot([HttpRoute("GET", "teapot")] WorkerRequest req)
    {
        var res = req.CreateResponse((HttpStatusCode)418);
        res.WriteString("short and stout");
        return res;
    }

    /// <summary>GET /relay/hello/{name}: calls /hello/{name} through the binding with a URL and reads the answer.</summary>
    [CloudflareWorker("RelayHello")]
    public async Task<WorkerResponse> RelayHello([HttpRoute("GET", "relay/hello/{name}")] WorkerRequest req, string name)
    {
        var answer = await env.Self.FetchAsync($"https://self.internal/hello/{name}");
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.Headers.Set("x-upstream-status", answer.Status.ToString());
        res.Headers.Set("x-upstream-served-by", answer.Headers["x-served-by"] ?? "");
        res.WriteString("relayed: " + await answer.ReadAsStringAsync());
        return res;
    }

    /// <summary>POST /relay/echo: calls /echo with a method, headers and a body.</summary>
    [CloudflareWorker("RelayEcho")]
    public async Task<WorkerResponse> RelayEcho([HttpRoute("POST", "relay/echo")] WorkerRequest req)
    {
        var headers = new HeadersCollection();
        headers.Add("x-trace", "relay-1");
        var answer = await env.Self.FetchAsync("https://self.internal/echo", new FetchOptions { Method = "POST", Headers = headers, Body = await req.ReadAsBytesAsync() });
        var res = req.CreateResponse((HttpStatusCode)answer.Status);
        res.Headers.Set("x-trace", answer.Headers["x-trace"] ?? "");
        res.WriteString(await answer.ReadAsStringAsync());
        return res;
    }

    /// <summary>GET /relay/teapot: a non-200 answer of the bound Worker is the answer, not an exception.</summary>
    [CloudflareWorker("RelayTeapot")]
    public async Task<WorkerResponse> RelayTeapot([HttpRoute("GET", "relay/teapot")] WorkerRequest req)
    {
        var answer = await env.Self.FetchAsync("https://self.internal/teapot");
        var res = req.CreateResponse((HttpStatusCode)answer.Status);
        res.WriteString(await answer.ReadAsStringAsync());
        return res;
    }

    /// <summary>GET /proxy/hello/{name}: forwards the incoming request itself (the WorkerRequest overload) to the bound Worker and returns its answer as it is.</summary>
    [CloudflareWorker("ProxyHello")]
    public async Task<WorkerResponse> ProxyHello([HttpRoute("GET", "proxy/hello/{name}")] WorkerRequest req, string name) =>
        await env.Self.FetchAsync(new ProxyRequest(req, $"https://self.internal/hello/{name}"));

    /// <summary>GET /async/{name}: an ASYNC target (it takes the call lock, unlike the synchronous hello): the relay below is lent its caller's ticket.</summary>
    [CloudflareWorker("AsyncHello")]
    public async Task<WorkerResponse> AsyncHello([HttpRoute("GET", "async/{name}")] WorkerRequest req, string name)
    {
        await Task.Delay(5);
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteString($"Async hello, {name}!");
        return res;
    }

    /// <summary>GET /relay/async/{name}: calls the async target through the binding and answers its status and body.</summary>
    [CloudflareWorker("RelayAsync")]
    public async Task<WorkerResponse> RelayAsync([HttpRoute("GET", "relay/async/{name}")] WorkerRequest req, string name)
    {
        var answer = await env.Self.FetchAsync($"https://self.internal/async/{name}");
        var res = req.CreateResponse((HttpStatusCode)answer.Status);
        res.WriteString(await answer.ReadAsStringAsync());
        return res;
    }

    /// <summary>GET /plain/{ms}: an async route that holds the lock for a while (WT-SVC checks the call lock under service calls).</summary>
    [CloudflareWorker("Plain")]
    public async Task<WorkerResponse> Plain([HttpRoute("GET", "plain/{ms:int}")] WorkerRequest req, int ms)
    {
        await Task.Delay(Math.Clamp(ms, 0, 5000));
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteString($"plain {ms}");
        return res;
    }
}

/// <summary>A request that is the incoming one with another URL, to show the <c>FetchAsync(WorkerRequest)</c> overload.</summary>
internal sealed class ProxyRequest(WorkerRequest inner, string url) : WorkerRequest
{
    private readonly Uri _url = new(url);

    public override string Method => inner.Method;

    public override Uri Url => _url;

    public override string Path => _url.AbsolutePath;

    public override QueryCollection Query => inner.Query;

    public override HeadersCollection Headers => inner.Headers;

    public override ValueTask<string> ReadAsStringAsync() => inner.ReadAsStringAsync();

    public override ValueTask<byte[]> ReadAsBytesAsync() => inner.ReadAsBytesAsync();
}
