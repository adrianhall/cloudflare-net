//#if (queue)
using System.Text.Json.Serialization;
//#endif

namespace CfNamespace;

/// <summary>A Worker handler. The generator wires the method to its trigger when you build.</summary>
public class CfItem
{
//#if (http)
    /// <summary>CfMethod CfRoute.</summary>
    [CloudflareWorker("CfItem")]
    public WorkerResponse Run([HttpRoute("CfMethod", "CfRoute")] WorkerRequest reqCfRouteParams)
    {
        var res = req.CreateResponse(System.Net.HttpStatusCode.OK);
        res.WriteString("CfItem");
        return res;
    }
//#endif
//#if (cron)
    /// <summary>Runs on the schedule CfSchedule (5-field cron, UTC).</summary>
    [CloudflareWorker("CfItem")]
    public Task Run([CronTrigger("CfSchedule")] CronContext cron)
    {
        _ = cron;
        return Task.CompletedTask;
    }
//#endif
//#if (queue)
    /// <summary>Consumes the queue CfQueue, one message at a time. A thrown exception retries the message.</summary>
    [CloudflareWorker("CfItem")]
    public Task Run([QueueConsumer("CfQueue")] QueueMessage<CfItemMessage> message)
    {
        _ = message.Body;
        return Task.CompletedTask;
    }
//#endif
}
//#if (queue)

/// <summary>The body of the messages of the queue (JSON, source-generated: every type that crosses a boundary is listed in a JsonSerializerContext, CFW0006).</summary>
public sealed record CfItemMessage(string Id);

/// <summary>JSON metadata of the queue message.</summary>
[JsonSerializable(typeof(CfItemMessage))]
public partial class CfItemJson : JsonSerializerContext;
//#endif
