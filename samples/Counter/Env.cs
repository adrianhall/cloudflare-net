namespace CounterApp;

/// <summary>The environment of the Counter Worker: the namespace of the <see cref="Counter"/> Durable Object.</summary>
[WorkerEnv]
public partial class Env
{
    /// <summary>The counters, one object per name.</summary>
    [DurableObjectBinding]
    public partial DurableObjectNamespace<Counter> Counters { get; }
}
