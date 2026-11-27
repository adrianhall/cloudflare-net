using System.Net;

namespace PerfDoApp;

/// <summary>GET /do/{kind}/{name}: one RPC to a fresh object of the variant; the headers say which isolates served it and which object it was.</summary>
public class PerfHandlers(Env env)
{
    private static string? s_isolate;
    private static int s_requests;

    /// <summary>Calls the object of <paramref name="kind"/> (<c>min</c>, <c>minasync</c>, <c>mininit</c>, <c>minsql</c>) once.</summary>
    [CloudflareWorker("Do")]
    public async Task<WorkerResponse> Do([HttpRoute("GET", "do/{kind}/{name}")] WorkerRequest req, string kind, string name)
    {
        var res = req.CreateResponse();
        s_isolate ??= Guid.NewGuid().ToString("N")[..8];
        res.Headers.Set("x-isolate", s_isolate);
        res.Headers.Set("x-isolate-request", (++s_requests).ToString());
        int value;
        switch (kind)
        {
            case "min":
                {
                    var stub = env.Min.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = await stub.Ping();
                    break;
                }

            case "minsqlq":
                {
                    var stub = env.MinSqlQuery.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = (int)await stub.Ping();
                    break;
                }

            case "minsqli":
                {
                    var stub = env.MinSqlInit.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = await stub.Ping();
                    break;
                }

            case "minjw":
            case "minjr":
            case "mindoc":
                {
                    var stub = env.MinJson.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = kind == "minjw" ? await stub.Writer() : kind == "minjr" ? await stub.Reader() : await stub.Doc();
                    break;
                }

            case "minarg":
                {
                    var stub = env.MinArg.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = await stub.Ping(1);
                    break;
                }

            case "minasync":
                {
                    var stub = env.MinAsync.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = await stub.PingAsync();
                    break;
                }

            case "mininit":
                {
                    var stub = env.MinInit.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = await stub.Ping();
                    break;
                }

            case "minsql":
                {
                    var stub = env.MinSql.GetByName(name);
                    res.Headers.Set("x-do-id", stub.Id.ToString());
                    value = (int)await stub.Ping();
                    break;
                }

            default:
                res.StatusCode = HttpStatusCode.NotFound;
                res.WriteString("unknown kind");
                return res;
        }

        res.WriteString(value.ToString());
        return res;
    }
}
