namespace Cloudflare.Workers.Testing;

/// <summary>The environment a test gives the Worker: variables, secrets and D1 databases, by env binding name (for example <c>DB</c>).</summary>
public sealed class TestEnv
{
    internal Dictionary<string, string> Strings { get; } = new(StringComparer.Ordinal);

    internal Dictionary<string, D1Fake> Databases { get; } = new(StringComparer.Ordinal);

    internal Dictionary<string, string> Objects { get; } = new(StringComparer.Ordinal);

    internal Dictionary<string, (string FullName, WorkflowSimulator Simulator)> Workflows { get; } = new(StringComparer.Ordinal);

    internal Dictionary<string, KvFake> Kv { get; } = new(StringComparer.Ordinal);

    internal Dictionary<string, R2Fake> Buckets { get; } = new(StringComparer.Ordinal);

    internal Dictionary<string, QueueFake> Queues { get; } = new(StringComparer.Ordinal);

    internal Dictionary<string, ServiceFake> Services { get; } = new(StringComparer.Ordinal);

    /// <summary>Creates an empty environment.</summary>
    /// <returns>The environment.</returns>
    public static TestEnv Create() => new();

    /// <summary>Sets a plain-text variable.</summary>
    /// <param name="name">The env binding name.</param>
    /// <param name="value">The value.</param>
    /// <returns>This instance.</returns>
    public TestEnv WithVar(string name, string value)
    {
        Strings[name] = value;
        return this;
    }

    /// <summary>Sets a secret (the Worker reads it through <c>Secret.Reveal()</c>).</summary>
    /// <param name="name">The env binding name.</param>
    /// <param name="value">The value.</param>
    /// <returns>This instance.</returns>
    public TestEnv WithSecret(string name, string value) => WithVar(name, value);

    /// <summary>Binds a D1 fake under an env binding name.</summary>
    /// <param name="binding">The env binding name (for example <c>DB</c>).</param>
    /// <param name="database">The fake.</param>
    /// <returns>This instance.</returns>
    public TestEnv WithD1(string binding, D1Fake database)
    {
        Databases[binding] = database;
        return this;
    }

    /// <summary>Binds a KV fake under an env binding name.</summary>
    /// <param name="binding">The env binding name (for example <c>CACHE</c>).</param>
    /// <param name="namespaceFake">The fake.</param>
    /// <returns>This instance.</returns>
    public TestEnv WithKv(string binding, KvFake namespaceFake)
    {
        Kv[binding] = namespaceFake;
        return this;
    }

    /// <summary>Binds an R2 fake under an env binding name.</summary>
    /// <param name="binding">The env binding name (for example <c>UPLOADS</c>).</param>
    /// <param name="bucket">The fake.</param>
    /// <returns>This instance.</returns>
    public TestEnv WithR2(string binding, R2Fake bucket)
    {
        Buckets[binding] = bucket;
        return this;
    }

    /// <summary>Binds a queue producer fake under an env binding name.</summary>
    /// <param name="binding">The env binding name (for example <c>JOBS</c>).</param>
    /// <param name="queue">The fake.</param>
    /// <returns>This instance.</returns>
    public TestEnv WithQueue(string binding, QueueFake queue)
    {
        Queues[binding] = queue;
        return this;
    }

    /// <summary>Binds a workflow of the Worker's own <typeparamref name="TWorkflow"/> under an env binding name; the simulator runs its instances.</summary>
    /// <typeparam name="TWorkflow">The workflow class.</typeparam>
    /// <param name="binding">The env binding name (for example <c>ORDERS</c>).</param>
    /// <param name="simulator">The simulator to use (to script failures and read what it recorded); a new one when <see langword="null"/>.</param>
    /// <returns>This instance.</returns>
    public TestEnv WithWorkflow<TWorkflow>(string binding, WorkflowSimulator? simulator = null)
        where TWorkflow : Cloudflare.Workers.Workflows.WorkflowBase
    {
        Workflows[binding] = (typeof(TWorkflow).FullName!, simulator ?? new WorkflowSimulator());
        return this;
    }

    /// <summary>Binds a Durable Object namespace of the Worker's own <typeparamref name="T"/> under an env binding name; the fake host creates the objects on first use.</summary>
    /// <typeparam name="T">The object class.</typeparam>
    /// <param name="binding">The env binding name (for example <c>COUNTERS</c>).</param>
    /// <returns>This instance.</returns>
    public TestEnv WithDurableObject<T>(string binding)
        where T : Cloudflare.Workers.DurableObjects.DurableObject
    {
        Objects[binding] = typeof(T).FullName!;
        return this;
    }

    /// <summary>Binds a service binding fake under an env binding name.</summary>
    /// <param name="binding">The env binding name (for example <c>AUTH</c>).</param>
    /// <param name="service">The fake (a handler, or <see cref="ServiceFake.To(TestHost)"/> another Worker's host).</param>
    /// <returns>This instance.</returns>
    public TestEnv WithService(string binding, ServiceFake service)
    {
        Services[binding] = service;
        return this;
    }
}
