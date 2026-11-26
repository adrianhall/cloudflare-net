using System.Net;

namespace HttpApp;

/// <summary>Routes that exercise the HTTP surface: routing, JSON, headers and cookies, failures, the body cap and cancellation (WT-HTTP).</summary>
public class HttpHandlers(ILogger<HttpHandlers> logger)
{
    private static int s_started;
    private static int s_completed;
    private static int s_cancelledAtEnd;

    /// <summary>GET /echo/{id:int}: the id as text (a typed route value).</summary>
    [CloudflareWorker("EchoId")]
    public WorkerResponse EchoId([HttpRoute("GET", "echo/{id:int}")] WorkerRequest req, int id)
    {
        var res = req.CreateResponse();
        res.WriteString($"id {id}");
        return res;
    }

    /// <summary>GET and PUT /resource: two methods on one path, so a POST is 405 with <c>Allow: GET, PUT</c>.</summary>
    [CloudflareWorker("Resource")]
    public WorkerResponse Resource([HttpRoute("GET", "resource")][HttpRoute("PUT", "resource")] WorkerRequest req) => req.CreateResponse(req.Method == "PUT" ? HttpStatusCode.NoContent : HttpStatusCode.OK);

    /// <summary>GET /files/{*path}: a catch-all segment, URL-decoded.</summary>
    [CloudflareWorker("Files")]
    public WorkerResponse Files([HttpRoute("GET", "files/{*path}")] WorkerRequest req, string path)
    {
        var res = req.CreateResponse();
        res.WriteString("path " + path);
        return res;
    }

    /// <summary>POST /json: JSON in, JSON out with a POCO result.</summary>
    [CloudflareWorker("Json")]
    public async Task<Summary> Json([HttpRoute("POST", "json")] WorkerRequest req)
    {
        var payload = await req.ReadFromJsonAsync<Payload>() ?? throw new InvalidOperationException("a payload is required");
        return new Summary(payload.A + payload.B.Length, payload.B.Length, string.Join("+", payload.B));
    }

    /// <summary>GET /headers: echoes request headers and sets single, repeated and cookie response headers.</summary>
    [CloudflareWorker("Headers")]
    public WorkerResponse Headers([HttpRoute("GET", "headers")] WorkerRequest req)
    {
        var res = req.CreateResponse();
        res.Headers.Set("x-one", "1");
        res.Headers.Add("x-multi", "a");
        res.Headers.Add("x-multi", "b");
        res.Headers.Add("set-cookie", "session=abc; Path=/; HttpOnly");
        res.Headers.Add("set-cookie", "theme=dark; Path=/; Max-Age=60");
        res.Headers.Set("x-echo-agent", req.Headers["x-agent"] ?? "none");
        res.Headers.Set("x-echo-multi", string.Join("|", req.Headers.GetValues("x-multi")));
        res.WriteString("headers");
        return res;
    }

    /// <summary>GET /boom: an unhandled exception (a 500 problem+json without detail and one error log entry).</summary>
    [CloudflareWorker("Boom")]
    public WorkerResponse Boom([HttpRoute("GET", "boom")] WorkerRequest req) => throw new InvalidOperationException("secret detail " + req.Query["tag"]);

    /// <summary>POST /upload: the number of body bytes received (the host rejects a body over the cap with 413).</summary>
    [CloudflareWorker("Upload")]
    public async Task<WorkerResponse> Upload([HttpRoute("POST", "upload")] WorkerRequest req)
    {
        var res = req.CreateResponse();
        res.WriteString("bytes " + (await req.ReadAsBytesAsync()).Length);
        return res;
    }

    /// <summary>GET /slow/{ms}: an asynchronous handler that waits on the invocation's token; it counts when it starts and finishes and when the token fires.</summary>
    [CloudflareWorker("Slow")]
    public async Task<WorkerResponse> Slow([HttpRoute("GET", "slow/{ms:int}")] WorkerRequest req, int ms, WorkerContext context)
    {
        Interlocked.Increment(ref s_started);
        context.CancellationToken.Register(() => Interlocked.Increment(ref s_cancelledAtEnd)); // not disposed: the point is to observe the cancellation at the end of the invocation
        await Task.Delay(ms);
        Interlocked.Increment(ref s_completed);
        logger.LogInformation("Slow {Ms} finished, token cancelled: {Cancelled}", ms, context.CancellationToken.IsCancellationRequested);
        var res = req.CreateResponse();
        res.WriteString($"slow {ms}");
        return res;
    }

    /// <summary>GET /cancel-state: the counters of <see cref="Slow"/>.</summary>
    [CloudflareWorker("CancelState")]
    public CancelState State([HttpRoute("GET", "cancel-state")] WorkerRequest req) => new(Volatile.Read(ref s_started), Volatile.Read(ref s_completed), Volatile.Read(ref s_cancelledAtEnd));
}
