namespace PerfDoApp;

/// <summary>The environment of the cold-start A/B Worker: one namespace per Durable Object variant.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>One synchronous RPC returning a constant; no initialisation, no storage.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinDo> Min { get; }

    /// <summary>The same with an asynchronous RPC.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinAsyncDo> MinAsync { get; }

    /// <summary>One query in the RPC, no initialisation.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinSqlQueryDo> MinSqlQuery { get; }

    /// <summary>A table created in <c>OnInitAsync</c>, a constant RPC.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinSqlInitDo> MinSqlInit { get; }

    /// <summary>Zero-argument RPCs that each use one piece of System.Text.Json (what does its first use cost?).</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinJsonDo> MinJson { get; }

    /// <summary>The synchronous RPC with one argument (the arguments have to be parsed).</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinArgDo> MinArg { get; }

    /// <summary>The same plus an <c>OnInitAsync</c> that does nothing.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinInitDo> MinInit { get; }

    /// <summary>The same plus SQL (a table created in <c>OnInitAsync</c>, a query in the RPC).</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<MinSqlDo> MinSql { get; }
}
