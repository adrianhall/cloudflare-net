namespace Orders;

/// <summary>The environment of the Orders Worker: the D1 database <c>app-db</c> (env binding <c>DB</c>) and one variable.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>The orders database.</summary>
    [D1Database("app-db")]
    public partial D1Database Db { get; }

    /// <summary>The currency shown in responses.</summary>
    [Var(Default = "EUR")]
    public partial string Currency { get; }

    /// <summary>A throwaway token used by the deployed end-to-end test (<c>--secrets-file</c>); no route returns it.</summary>
    [Secret]
    public partial Secret ApiToken { get; }
}
