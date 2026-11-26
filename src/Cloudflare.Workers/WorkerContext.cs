namespace Cloudflare.Workers;

/// <summary>The context of one invocation. Handlers may declare a parameter of this type.</summary>
public sealed class WorkerContext
{
    private static int s_nextInvocation;
    private readonly CancellationTokenSource _cts = new();

    internal WorkerContext(WorkerEnv env, WorkerRequest? request, int hostContextHandle)
    {
        EnvBase = env;
        Request = request;
        HostContextHandle = hostContextHandle;
        InvocationId = "inv-" + (++s_nextInvocation).ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    /// <summary>Gets an identifier unique within this isolate.</summary>
    public string InvocationId { get; }

    /// <summary>Gets per-invocation storage for middleware and handlers.</summary>
    public IDictionary<object, object> Items { get; } = new Dictionary<object, object>();

    /// <summary>Gets the request-scoped token. It is cancelled when the invocation ends (and, where the platform delivers it, when the client disconnects).</summary>
    public CancellationToken CancellationToken => _cts.Token;

    /// <summary>Gets the environment base object (the user's <c>Env</c> derives from it).</summary>
    public WorkerEnv EnvBase { get; }

    /// <summary>Gets the HTTP request, or <see langword="null"/> for non-HTTP triggers.</summary>
    public WorkerRequest? Request { get; }

    /// <summary>Gets a value indicating whether this invocation is an HTTP request.</summary>
    public bool IsHttp => Request is not null;

    internal int HostContextHandle { get; }

    internal void End() => _cts.Cancel();
}
