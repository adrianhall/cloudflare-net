//#if (queue)
using System.Text.Json.Serialization;
//#endif

namespace CfNamespace;

public partial class Env
{
//#if (d1)
    /// <summary>The D1 database CfResource.</summary>
    [D1Database("CfResource"CfNameArg)]
    public partial D1Database CfItem { get; }
//#endif
//#if (kv)
    /// <summary>The KV namespace CfResource.</summary>
    [KvNamespace("CfResource"CfNameArg)]
    public partial KvNamespace CfItem { get; }
//#endif
//#if (r2)
    /// <summary>The R2 bucket CfResource.</summary>
    [R2Bucket("CfResource"CfNameArg)]
    public partial R2Bucket CfItem { get; }
//#endif
//#if (queue)
    /// <summary>A producer of the queue CfResource (the message body is the record CfItemMessage below; JSON is source-generated, CFW0006).</summary>
    [QueueProducer("CfResource"CfNameArg)]
    public partial QueueProducer<CfItemMessage> CfItem { get; }
//#endif
//#if (service)
    /// <summary>A service binding to the Worker CfResource: <c>await env.CfItem.FetchAsync(request)</c> (fetch only; typed RPC is not part of v1). The resource is the name of the bound Worker.</summary>
    [ServiceBinding("CfResource"CfNameArg)]
    public partial ServiceBinding CfItem { get; }
//#endif
//#if (var)
    /// <summary>A plain-text variable; CfResource is its default value.</summary>
    [Var(Default = "CfResource"CfNameArg)]
    public partial string CfItem { get; }
//#endif
//#if (secret)
    /// <summary>A secret. Set it with `cf deploy --secrets-file` or `cf workers secrets update`; never put its value in source (CFW0015).</summary>
    [Secret(CfSecretArg)]
    public partial Secret CfItem { get; }
//#endif
}
//#if (queue)

/// <summary>The body of the messages of the queue CfResource.</summary>
public sealed record CfItemMessage(string Id);

/// <summary>JSON metadata of the queue message.</summary>
[JsonSerializable(typeof(CfItemMessage))]
public partial class CfItemJson : JsonSerializerContext;
//#endif
