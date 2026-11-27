using System.Net;

namespace CfApp.Worker.Handlers;

/// <summary>The hello routes. Add handlers with `dotnet new cfworker-handler`.</summary>
public class HelloHandlers(Env env)
{
    /// <summary>GET /hello/{name}: plain text.</summary>
    [CloudflareWorker("Hello")]
    public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteString($"{env.Greeting}, {name}!");
        return res;
    }

    /// <summary>GET /hello/{name}/json: the same greeting as JSON.</summary>
    [CloudflareWorker("HelloJson")]
    public WorkerResponse HelloJson([HttpRoute("GET", "hello/{name}/json")] WorkerRequest req, string name)
    {
        var res = req.CreateResponse(HttpStatusCode.OK);
        res.WriteAsJson(new Hello($"{env.Greeting}, {name}!"));
        return res;
    }
}
