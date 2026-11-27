using System.Net;

namespace CounterApp;

/// <summary>HTTP routes that call the counters: plain RPC, nested calls and the negative control of the call-lock lending.</summary>
public class CounterHandlers(Env env)
{
    /// <summary>GET /counter/{name}: the count.</summary>
    [CloudflareWorker("GetCount")]
    public async Task<WorkerResponse> GetCount([HttpRoute("GET", "counter/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        res.WriteString((await env.Counters.GetByName(name).Get()).ToString());
        return res;
    }

    /// <summary>POST /counter/{name}/increment?by=n: adds and returns the new count.</summary>
    [CloudflareWorker("Increment")]
    public async Task<WorkerResponse> Increment([HttpRoute("POST", "counter/{name}/increment")] WorkerRequest req, string name)
    {
        var by = long.TryParse(req.Query["by"], out var n) ? n : 1;
        var res = req.CreateResponse();
        res.WriteString((await env.Counters.GetByName(name).IncrementAsync(by)).ToString());
        return res;
    }

    /// <summary>GET /counter/{name}/stats: forwards to the object's <c>fetch</c>.</summary>
    [CloudflareWorker("Stats")]
    public async Task<WorkerResponse> Stats([HttpRoute("GET", "counter/{name}/stats")] WorkerRequest req, string name) =>
        await env.Counters.GetByName(name).FetchAsync(req);

    /// <summary>GET /counter/{name}/parent: forwards to the object's <c>fetch</c>, which answers with the <c>x-cfw-parent</c> header it sees (always <c>none</c>).</summary>
    [CloudflareWorker("Parent")]
    public async Task<WorkerResponse> Parent([HttpRoute("GET", "counter/{name}/parent")] WorkerRequest req, string name) =>
        await env.Counters.GetByName(name).FetchAsync(req);

    /// <summary>GET /headers-seen: whether the request that reached the handler still carries the host's internal <c>x-cfw-parent</c> header (it never does).</summary>
    [CloudflareWorker("HeadersSeen")]
    public WorkerResponse HeadersSeen([HttpRoute("GET", "headers-seen")] WorkerRequest req)
    {
        var res = req.CreateResponse();
        res.WriteString(req.Headers["x-cfw-parent"] ?? "none");
        return res;
    }

    /// <summary>GET /after-release/{name}: starts a Durable Object call that begins after the handler has returned (and released the lock); the answer comes first.</summary>
    [CloudflareWorker("AfterRelease")]
    public async Task<WorkerResponse> AfterRelease([HttpRoute("GET", "after-release/{name}")] WorkerRequest req, string name)
    {
        var stub = env.Counters.GetByName(name);
        _ = Task.Run(async () =>
        {
            await Task.Yield();
            await stub.IncrementAsync();
        });
        await Task.CompletedTask;
        var res = req.CreateResponse();
        res.WriteString("started");
        return res;
    }

    /// <summary>GET /do-first/{name}: one RPC to a fresh object (the cold-start A/B: the Worker and the object are both cold); the id header says which object it was.</summary>
    [CloudflareWorker("DoFirst")]
    public async Task<WorkerResponse> DoFirst([HttpRoute("GET", "do-first/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        Identify(res);
        var stub = env.Counters.GetByName(name);
        res.Headers.Set("x-do-id", stub.Id.ToString());
        res.WriteString((await stub.IncrementAsync()).ToString());
        return res;
    }

#if CFW_PERF_NOSQL
    /// <summary>Measurement build only: GET /do-first-nosql/{name}, like /do-first but the RPC does no storage work.</summary>
    [CloudflareWorker("DoFirstNoSql")]
    public async Task<WorkerResponse> DoFirstNoSql([HttpRoute("GET", "do-first-nosql/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        Identify(res);
        var stub = env.Counters.GetByName(name);
        res.Headers.Set("x-do-id", stub.Id.ToString());
        res.WriteString((await stub.PingAsync()).ToString());
        return res;
    }
#endif

    /// <summary>GET /nest/{name}?url=: Worker → Durable Object → awaited fetch (a nested call: the Worker's call is parked while the object runs).</summary>
    [CloudflareWorker("Nest")]
    public async Task<WorkerResponse> Nest([HttpRoute("GET", "nest/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        res.WriteString(await env.Counters.GetByName(name).FetchUpstreamAsync(req.Query["url"]!));
        return res;
    }

    /// <summary>GET /chain/{prefix}?depth=n&amp;url=: Worker → counter → counter … → fetch.</summary>
    [CloudflareWorker("Chain")]
    public async Task<WorkerResponse> Chain([HttpRoute("GET", "chain/{prefix}")] WorkerRequest req, string prefix)
    {
        var depth = int.Parse(req.Query["depth"] ?? "2");
        var res = req.CreateResponse();
        res.WriteString(await env.Counters.GetByName($"{prefix}-{depth}").ChainAsync(prefix, depth, req.Query["url"]!));
        return res;
    }

    /// <summary>GET /whenall?n=k&amp;url=: the Worker calls k counters at once (<c>Task.WhenAll</c> of outbound calls).</summary>
    [CloudflareWorker("WhenAll")]
    public async Task<WorkerResponse> WhenAll([HttpRoute("GET", "whenall")] WorkerRequest req)
    {
        var count = int.Parse(req.Query["n"] ?? "3");
        var url = req.Query["url"]!;
        var tasks = Enumerable.Range(0, count).Select(i => env.Counters.GetByName($"w-{i}").FetchUpstreamAsync(url).AsTask());
        var res = req.CreateResponse();
        res.WriteString(string.Join(",", await Task.WhenAll(tasks)));
        return res;
    }

    /// <summary>GET /nested-whenall/{prefix}?n=k&amp;url=: Worker → counter → <c>Task.WhenAll</c> of counters → fetch.</summary>
    [CloudflareWorker("NestedWhenAll")]
    public async Task<WorkerResponse> NestedWhenAll([HttpRoute("GET", "nested-whenall/{prefix}")] WorkerRequest req, string prefix)
    {
        var count = int.Parse(req.Query["n"] ?? "3");
        var res = req.CreateResponse();
        res.WriteString(string.Join(",", await env.Counters.GetByName($"{prefix}-root").ParallelAsync(prefix, count, req.Query["url"]!)));
        return res;
    }

    /// <summary>GET /try-nest/{name}?url=: like /nest but reports a failed call: status 503 and the host's reason (the negative control without lending).</summary>
    [CloudflareWorker("TryNest")]
    public async Task<WorkerResponse> TryNest([HttpRoute("GET", "try-nest/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        try
        {
            res.WriteString(await env.Counters.GetByName(name).FetchUpstreamAsync(req.Query["url"]!));
        }
        catch (DurableObjectException e)
        {
            res.StatusCode = HttpStatusCode.ServiceUnavailable;
            res.Headers.Set("x-cfw-reason", e.Reason ?? "none");
            res.WriteString(e.Message);
        }

        return res;
    }

    /// <summary>GET /fail/{name}: the object throws; the call fails with its message.</summary>
    [CloudflareWorker("Fail")]
    public async Task<WorkerResponse> Fail([HttpRoute("GET", "fail/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        try
        {
            await env.Counters.GetByName(name).Fail("boom from the object");
        }
        catch (DurableObjectException e)
        {
            res.StatusCode = HttpStatusCode.BadGateway;
            res.WriteString(e.Message);
        }

        return res;
    }

    /// <summary>GET /plain/{ms}: a plain asynchronous request (a .NET timer), used to interleave with the nested calls.</summary>
    [CloudflareWorker("Plain")]
    public async Task<WorkerResponse> Plain([HttpRoute("GET", "plain/{ms:int}")] WorkerRequest req, int ms)
    {
        await Task.Delay(ms);
        var res = req.CreateResponse();
        res.WriteString($"plain {ms}");
        return res;
    }

    /// <summary>GET /counter/{name}/info: alarms fired, the pending alarm time, inits (all RPC).</summary>
    [CloudflareWorker("Info")]
    public async Task<WorkerResponse> Info([HttpRoute("GET", "counter/{name}/info")] WorkerRequest req, string name)
    {
        var stub = env.Counters.GetByName(name);
        var res = req.CreateResponse();
        res.WriteString($"{await stub.Alarms()},{await stub.AlarmTimeAsync()},{await stub.Inits()}");
        return res;
    }

    /// <summary>POST /counter/{name}/alarm?ms=n: schedules the alarm (n = -1 cancels it).</summary>
    [CloudflareWorker("Alarm")]
    public async Task<WorkerResponse> Alarm([HttpRoute("POST", "counter/{name}/alarm")] WorkerRequest req, string name)
    {
        var ms = int.Parse(req.Query["ms"] ?? "100");
        var stub = env.Counters.GetByName(name);
        if (int.TryParse(req.Query["failures"], out var failures)) await stub.FailAlarmsUntil(failures);
        if (ms < 0) await stub.CancelAlarmAsync();
        else await stub.ScheduleAlarmAsync(ms);
        return req.CreateResponse(HttpStatusCode.NoContent);
    }

    /// <summary>POST /counter/{name}/set?value=n&amp;fail=1: SQL and key-value writes in one transaction; with fail=1 it rolls back.</summary>
    [CloudflareWorker("SetBoth")]
    public async Task<WorkerResponse> SetBoth([HttpRoute("POST", "counter/{name}/set")] WorkerRequest req, string name)
    {
        var stub = env.Counters.GetByName(name);
        var result = await stub.SetBoth(long.Parse(req.Query["value"] ?? "0"), req.Query["fail"] == "1");
        var res = req.CreateResponse();
        res.WriteString($"{result},{await stub.KvGet("last-set") ?? "none"},{await stub.Get()}");
        return res;
    }

    /// <summary>GET /counter/{name}/keys?prefix=: the key-value keys with a prefix.</summary>
    [CloudflareWorker("Keys")]
    public async Task<WorkerResponse> Keys([HttpRoute("GET", "counter/{name}/keys")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        res.WriteString(string.Join(",", await env.Counters.GetByName(name).KvKeys(req.Query["prefix"] ?? string.Empty)));
        return res;
    }

    /// <summary>POST /counter/{name}/slow?by=n&amp;ms=m: adds after a .NET timer inside the object.</summary>
    [CloudflareWorker("IncrementSlow")]
    public async Task<WorkerResponse> IncrementSlow([HttpRoute("POST", "counter/{name}/slow")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        res.WriteString((await env.Counters.GetByName(name).IncrementSlowAsync(long.Parse(req.Query["by"] ?? "1"), int.Parse(req.Query["ms"] ?? "30"))).ToString());
        return res;
    }

    /// <summary>GET /unique: creates a unique id, increments that object by 7 and reads it back through the id string.</summary>
    [CloudflareWorker("Unique")]
    public async Task<WorkerResponse> Unique([HttpRoute("GET", "unique")] WorkerRequest req)
    {
        var id = env.Counters.NewUniqueId();
        await env.Counters.Get(id).IncrementAsync(7);
        var again = env.Counters.Get(env.Counters.IdFromString(id.ToString()));
        var res = req.CreateResponse();
        res.WriteString($"{id.ToString().Length},{await again.Get()},{env.Counters.IdFromName("fixed").Name}");
        return res;
    }

    private static void Identify(WorkerResponse res)
    {
        res.Headers.Set("x-isolate", IsolateInfo.Id);
        res.Headers.Set("x-isolate-request", IsolateInfo.NextRequest().ToString());
    }

    /// <summary>GET /cold/{name}: ONE Worker → Durable Object call (an asynchronous increment that also reports the object's isolate); the headers say which isolates served it (PT-COLD-DO measures that first RPC only).</summary>
    [CloudflareWorker("Cold")]
    public async Task<WorkerResponse> Cold([HttpRoute("GET", "cold/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        Identify(res);
        var stub = env.Counters.GetByName(name);
        var answer = (await stub.IncrementWithIsolateAsync()).Split('|');
        res.Headers.Set("x-do-id", stub.Id.ToString());
        res.Headers.Set("x-do-isolate", $"{answer[1]}|{answer[2]}");
        res.WriteString(answer[0]);
        return res;
    }

    /// <summary>GET /chain-cold/{prefix}?depth=n: Worker → counter → … → counter with no I/O at the end (PT-COLD-CHAIN); the headers carry the ids of every object of the chain.</summary>
    [CloudflareWorker("ChainCold")]
    public async Task<WorkerResponse> ChainCold([HttpRoute("GET", "chain-cold/{prefix}")] WorkerRequest req, string prefix)
    {
        var depth = int.Parse(req.Query["depth"] ?? "1");
        var res = req.CreateResponse();
        Identify(res);
        res.Headers.Set("x-do-ids", string.Join(",", Enumerable.Range(0, depth + 1).Select(i => env.Counters.GetByName($"{prefix}-{i}").Id.ToString())));
        res.WriteString(await env.Counters.GetByName($"{prefix}-{depth}").ChainAsync(prefix, depth, string.Empty));
        return res;
    }

    /// <summary>GET /nest-iso/{name}?url=: Worker → object → awaited fetch; the body says whether the object shared this isolate (<c>status|doIsolate|activation</c>). A call the host rejected is a 503 with its reason (a <c>lock-reentry</c> would be a finding).</summary>
    [CloudflareWorker("NestIso")]
    public async Task<WorkerResponse> NestIso([HttpRoute("GET", "nest-iso/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse();
        Identify(res);
        try
        {
            res.WriteString(await env.Counters.GetByName(name).FetchInfoAsync(req.Query["url"]!));
        }
        catch (DurableObjectException e)
        {
            res.StatusCode = HttpStatusCode.ServiceUnavailable;
            res.Headers.Set("x-cfw-reason", e.Reason ?? "none");
            res.WriteString(e.Message);
        }

        return res;
    }

    /// <summary>GET /fail-reason/{name}?message=: the object throws the message; the answer carries the exception's <c>Reason</c> (a <c>CFW:&lt;reason&gt;:</c> prefix survives the real RPC).</summary>
    [CloudflareWorker("FailReason")]
    public async Task<WorkerResponse> FailReason([HttpRoute("GET", "fail-reason/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse(HttpStatusCode.BadGateway);
        try
        {
            await env.Counters.GetByName(name).Fail(req.Query["message"] ?? "failed");
        }
        catch (DurableObjectException e)
        {
            res.Headers.Set("x-cfw-reason", e.Reason ?? "none");
            res.WriteString(e.Message);
        }

        return res;
    }
}
