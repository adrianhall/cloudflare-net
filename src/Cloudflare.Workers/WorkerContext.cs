using System.ComponentModel;
using Cloudflare.Workers.Logging;

namespace Cloudflare.Workers;

/// <summary>The context of one invocation. Handlers may declare a parameter of this type.</summary>
public sealed class WorkerContext
{
    private static int s_nextInvocation;
    private readonly CancellationTokenSource _cts = new();
    private object?[] _scoped = [];

    internal WorkerContext(WorkerEnv env, WorkerRequest? request, int hostContextHandle)
    {
        EnvBase = env;
        Request = request;
        HostContextHandle = hostContextHandle;
        InvocationId = "inv-" + (++s_nextInvocation).ToString(System.Globalization.CultureInfo.InvariantCulture);
        // The platform's request id is the first thing to look for in Workers Logs, so it is a scope of every entry.
        if (request?.Headers["cf-ray"] is { } ray) Scopes.Add(new LogScope("cfRay", ray));
    }

    /// <summary>Gets an identifier unique within this isolate.</summary>
    public string InvocationId { get; }

    /// <summary>Gets the name of the handler (the <c>[CloudflareWorker]</c> name) serving this invocation, once routing has chosen it.</summary>
    public string? HandlerName { get; private set; }

    /// <summary>Gets per-invocation storage for middleware and handlers.</summary>
    public IDictionary<object, object> Items { get; } = new Dictionary<object, object>();

    /// <summary>Gets the request-scoped token. It is cancelled when the invocation ends (and, where the platform delivers it, when the client disconnects).</summary>
    public CancellationToken CancellationToken => _cts.Token;

    /// <summary>Gets the environment base object (the user's <c>Env</c> derives from it).</summary>
    public WorkerEnv EnvBase { get; }

    /// <summary>Gets the HTTP request, or <see langword="null"/> for non-HTTP triggers.</summary>
    public WorkerRequest? Request { get; }

    /// <summary>Gets or sets the HTTP response. The handler's response is stored here before the middleware chain unwinds; a middleware may replace it or set it without calling <c>next</c>.</summary>
    public WorkerResponse? Response { get; set; }

    /// <summary>Gets a value indicating whether this invocation is an HTTP request.</summary>
    public bool IsHttp => Request is not null;

    internal int HostContextHandle { get; }

    internal List<LogScope> Scopes { get; } = [];

    /// <summary>Creates a logger for a category whose entries carry this invocation's id, handler name and scopes.</summary>
    /// <param name="categoryName">The category.</param>
    /// <returns>The logger.</returns>
    public ILogger GetLogger(string categoryName) => new Logger(categoryName, this);

    /// <summary>Starts a log scope for this invocation: its value is added to every entry until disposed.</summary>
    /// <param name="name">The scope name.</param>
    /// <param name="value">The scope value.</param>
    /// <returns>A handle that ends the scope.</returns>
    public IDisposable BeginScope(string name, object? value)
    {
        var scope = new LogScope(name, value);
        Scopes.Add(scope);
        return new ScopeHandle(Scopes, scope);
    }

    /// <summary>Records the handler chosen by the generated router. For generated code.</summary>
    /// <param name="name">The handler name.</param>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public void SetHandler(string name) => HandlerName = name;

    /// <summary>Logs the exception of a failed handler as an error entry of this invocation. For generated code.</summary>
    /// <param name="exception">The failure.</param>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public void LogFailure(Exception exception)
    {
        ArgumentNullException.ThrowIfNull(exception);
        try
        {
            new Logger("Cloudflare.Workers.Host", this).Log(LogLevel.Error, default, exception, "Unhandled exception in handler {Handler}", [HandlerName]);
        }
        catch (InvalidOperationException)
        {
            // No host bridge (a desktop unit test without a TestHost).
        }
    }

    /// <summary>Gets a scoped service instance created earlier in this invocation. For generated code.</summary>
    /// <param name="slot">The service slot.</param>
    /// <returns>The instance or <see langword="null"/>.</returns>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public object? GetScoped(int slot) => slot < _scoped.Length ? _scoped[slot] : null;

    /// <summary>Stores a scoped service instance for this invocation. For generated code.</summary>
    /// <param name="slot">The service slot.</param>
    /// <param name="instance">The instance.</param>
    /// <returns>The same instance.</returns>
    [EditorBrowsable(EditorBrowsableState.Never)]
    public object SetScoped(int slot, object instance)
    {
        if (slot >= _scoped.Length) Array.Resize(ref _scoped, Math.Max(slot + 1, _scoped.Length * 2));
        _scoped[slot] = instance;
        return instance;
    }

    internal void End() => _cts.Cancel();

    internal readonly record struct LogScope(string Name, object? Value);

    private sealed class ScopeHandle(List<LogScope> scopes, LogScope scope) : IDisposable
    {
        public void Dispose() => scopes.Remove(scope);
    }
}
