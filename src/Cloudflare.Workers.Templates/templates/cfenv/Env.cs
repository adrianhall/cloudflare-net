namespace CfNamespace;

/// <summary>The bindings of the Worker. Each attributed property becomes a binding in cloudflare.dotnet.ts when you build. Add more with `dotnet new cfbinding`.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>A plain-text variable with a default value.</summary>
    [Var(Default = "Hello")]
    public partial string Greeting { get; }

    // [D1Database("app-db")] public partial D1Database Db { get; }
    // [KvNamespace("cache")] public partial KvNamespace Cache { get; }
    // [Secret] public partial Secret ApiToken { get; }
}
