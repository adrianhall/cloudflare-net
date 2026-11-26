using System.Net;
using Cloudflare.Workers;
using Cloudflare.Workers.Http;

namespace HelloWorker;

/// <summary>The handlers of the hello sample.</summary>
public class HelloHandlers
{
    // Counts handler entries in this isolate. Because async calls run one at a time (DEC-69, FIFO), the order of these numbers is
    // the order in which the host lock was granted; the workerd tests read it from the x-start-order header.
    private const int MaxDelayMs = 10_000;

    private static int s_started;

    // Per-isolate identity for the deployed tests: a fresh isolate starts a fresh .NET runtime, so the first request has s_requests == 1
    // and the isolate id changes. Both are created inside a request, never at module scope.
    private static readonly string s_isolate = Guid.NewGuid().ToString("N")[..8];
    private static int s_requests;

    /// <summary>GET /hello/{name}: a synchronous handler.</summary>
    [CloudflareWorker("Hello")]
    public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse(HttpStatusCode.OK);
        Identify(res);
        res.WriteString($"Hello, {name}!");
        return res;
    }

    /// <summary>GET /delay/{ms}: an asynchronous handler that awaits only a .NET timer.</summary>
    [CloudflareWorker("Delay")]
    public async Task<WorkerResponse> Delay([HttpRoute("GET", "delay/{ms:int}")] WorkerRequest req, int ms)
    {
        // The delay is bounded so a request cannot hold the per-isolate call lock for long: negative is a client error, large values are clamped.
        if (ms < 0)
        {
            var bad = req.CreateResponse(HttpStatusCode.BadRequest);
            bad.WriteString("ms must be 0 or greater");
            return bad;
        }

        ms = Math.Min(ms, MaxDelayMs);
        var order = ++s_started;
        await Task.Delay(ms);
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.Headers.Set("x-start-order", order.ToString());
        Identify(res);
        res.WriteString($"delayed {ms} ms");
        return res;
    }

    /// <summary>GET /fetch?url=...: an asynchronous handler that awaits a host fetch and echoes the upstream body.</summary>
    [CloudflareWorker("FetchRelay")]
    public async Task<WorkerResponse> FetchRelay([HttpRoute("GET", "fetch")] WorkerRequest req, WorkerContext context)
    {
        var order = ++s_started;
        var url = req.Query["url"];
        if (url is null)
        {
            var bad = req.CreateResponse(HttpStatusCode.BadRequest);
            bad.WriteString("missing ?url=");
            return bad;
        }

        var upstream = await Fetch.Default.FetchAsync(url, ct: context.CancellationToken);
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.Headers.Set("x-start-order", order.ToString());
        res.WriteString("upstream " + upstream.Status + ": " + await upstream.ReadAsStringAsync());
        return res;
    }

    private static void Identify(WorkerResponse res)
    {
        res.Headers.Set("x-isolate", s_isolate);
        res.Headers.Set("x-isolate-request", (++s_requests).ToString());
    }
}
