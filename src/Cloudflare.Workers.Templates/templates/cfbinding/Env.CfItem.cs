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
    // Service bindings are not supported by the generator yet (deferred, IMP-41): there is no attribute to declare one. Bind the other Worker in cloudflare.config.ts
    // (bindings.service) and call it through the platform until the attribute exists. Intended name: CfItem for the Worker CfResource.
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
