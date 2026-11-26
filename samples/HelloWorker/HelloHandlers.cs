using System.Net;
using Cloudflare.Workers;
using Cloudflare.Workers.Http;

namespace HelloWorker;

/// <summary>The handlers of the hello sample.</summary>
public class HelloHandlers
{
    /// <summary>GET /hello/{name}: a synchronous handler.</summary>
    [CloudflareWorker("Hello")]
    public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteString($"Hello, {name}!");
        return res;
    }

    /// <summary>GET /delay/{ms}: an asynchronous handler that awaits only a .NET timer.</summary>
    [CloudflareWorker("Delay")]
    public async Task<WorkerResponse> Delay([HttpRoute("GET", "delay/{ms:int}")] WorkerRequest req, int ms)
    {
        await Task.Delay(ms);
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteString($"delayed {ms} ms");
        return res;
    }

    /// <summary>GET /fetch?url=...: an asynchronous handler that awaits a host fetch and echoes the upstream body.</summary>
    [CloudflareWorker("FetchRelay")]
    public async Task<WorkerResponse> FetchRelay([HttpRoute("GET", "fetch")] WorkerRequest req, WorkerContext context)
    {
        var url = req.Query["url"];
        if (url is null)
        {
            var bad = req.CreateResponse(HttpStatusCode.BadRequest);
            bad.WriteString("missing ?url=");
            return bad;
        }

        var upstream = await Fetch.Default.FetchAsync(url, ct: context.CancellationToken);
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteString("upstream " + upstream.Status + ": " + await upstream.ReadAsStringAsync());
        return res;
    }
}
