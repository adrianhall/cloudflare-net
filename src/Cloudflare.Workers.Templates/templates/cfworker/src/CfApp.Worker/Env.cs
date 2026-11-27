//#if (durableObjects)
using CfApp.Worker.DurableObjects;
//#endif
//#if (workflow)
using CfApp.Worker.Workflows;
//#endif

namespace CfApp.Worker;

/// <summary>The bindings of the Worker. Each attributed property becomes a binding in cloudflare.dotnet.ts when you build.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>The greeting of the hello route (a plain-text variable; override it in cloudflare.config.ts or the dashboard).</summary>
    [Var(Default = "Hello")]
    public partial string Greeting { get; }
//#if (durableObjects)

    /// <summary>The counters, one Durable Object per name.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<Counter> Counters { get; }
//#endif
//#if (workflow)

    /// <summary>The fulfilment workflow.</summary>
    [WorkflowBinding]
    public partial WorkflowBinding<OrderWorkflow, OrderInput, OrderResult> Fulfilment { get; }
//#endif
//#if (d1)

    /// <summary>The application database.</summary>
    [D1Database("app-db")]
    public partial D1Database Db { get; }
//#endif
}
