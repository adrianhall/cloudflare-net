using System.Runtime.CompilerServices;
using System.Text;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;

namespace Cloudflare.Workers.Testing;

/// <summary>A request to send through <see cref="TestHost"/>.</summary>
/// <param name="Method">The HTTP method.</param>
/// <param name="Url">The absolute URL (or a path, which is resolved against <c>https://test.local</c>).</param>
/// <param name="Body">The body text.</param>
/// <param name="Headers">Request headers.</param>
public sealed record TestRequest(string Method, string Url, string? Body = null, IReadOnlyDictionary<string, string>? Headers = null)
{
    /// <summary>Creates a GET request.</summary>
    /// <param name="url">The URL or path.</param>
    /// <returns>The request.</returns>
    public static TestRequest Get(string url) => new("GET", url);

    /// <summary>Creates a POST request with a JSON body.</summary>
    /// <param name="url">The URL or path.</param>
    /// <param name="json">The JSON text.</param>
    /// <returns>The request.</returns>
    public static TestRequest PostJson(string url, string json) => new("POST", url, json, new Dictionary<string, string> { ["content-type"] = "application/json" });
}

/// <summary>A response from <see cref="TestHost"/>.</summary>
/// <param name="Status">The status code.</param>
/// <param name="Headers">The response headers.</param>
/// <param name="Body">The body bytes.</param>
public sealed record TestResponse(int Status, HeadersCollection Headers, byte[] Body)
{
    /// <summary>Gets the body as UTF-8 text.</summary>
    public string Text => Encoding.UTF8.GetString(Body);
}

/// <summary>
/// Runs a Worker's generated dispatcher on the desktop CLR through the real entry points (<c>Entry.Route</c>, <c>HandleFetch</c>, <c>HandleFetchAsync</c>)
/// with a fake host: US-TST-01/02. It installs a <see cref="TestHostBridge"/> as <see cref="HostBridge.Current"/> (one host at a time: run such tests
/// in a non-parallel collection) and restores the previous bridge when disposed.
/// </summary>
public sealed class TestHost : IDisposable
{
    private readonly IHostBridge? _previousBridge;
    private readonly TimeProvider _previousTime;
    private readonly int _envHandle;
    private readonly Dictionary<string, WorkflowSimulator> _workflows;
    private bool _disposed;

    private TestHost(TestEnv env, TimeProvider? time)
    {
        Bridge = new TestHostBridge();
        _previousBridge = TryGetCurrent();
        HostBridge.Current = Bridge;
        _previousTime = ServiceDefaults.TimeProvider;
        if (time is not null) ServiceDefaults.TimeProvider = time;
        ServiceDefaults.ResetSingletons(); // a singleton lives for the isolate; each test host starts from scratch
        _envHandle = Bridge.RegisterEnv(env);
        _workflows = env.Workflows.ToDictionary(w => w.Key, w => w.Value.Simulator, StringComparer.Ordinal);
    }

    /// <summary>Gets the host handle of the test environment (<c>new Env(host.EnvHandle)</c> builds the user's Env over it).</summary>
    public int EnvHandle => _envHandle;

    /// <summary>Gets the fake host (captured logs, scripted fetch).</summary>
    public TestHostBridge Bridge { get; }

    /// <summary>Gets the scripted outbound HTTP.</summary>
    public FakeFetch Fetch => Bridge.Fetch;

    /// <summary>Gets the simulator of a workflow binding of the test environment.</summary>
    /// <param name="binding">The env binding name.</param>
    /// <returns>The simulator.</returns>
    public WorkflowSimulator Workflow(string binding) => _workflows.TryGetValue(binding, out var simulator) ? simulator : throw new InvalidOperationException($"The test environment has no workflow bound as '{binding}'.");

    /// <summary>Gets the captured log lines.</summary>
    public IReadOnlyList<CapturedLog> Logs => Bridge.Logs;

    /// <summary>Creates a host for the Worker in the calling assembly (its module initializers have run when its types are loaded).</summary>
    /// <param name="env">The environment.</param>
    /// <param name="time">A time provider for services that ask for one, or <see langword="null"/>.</param>
    /// <returns>The host.</returns>
    public static TestHost Create(TestEnv? env = null, TimeProvider? time = null) => new(env ?? TestEnv.Create(), time);

    /// <summary>Creates a host for the Worker assembly that contains <typeparamref name="TMarker"/>, forcing its module initializers (generated registration) to run.</summary>
    /// <typeparam name="TMarker">Any type of the Worker assembly.</typeparam>
    /// <param name="env">The environment.</param>
    /// <param name="time">A time provider for services that ask for one, or <see langword="null"/>.</param>
    /// <returns>The host.</returns>
    public static TestHost Create<TMarker>(TestEnv? env = null, TimeProvider? time = null)
    {
        RuntimeHelpers.RunModuleConstructor(typeof(TMarker).Module.ModuleHandle);
        return new TestHost(env ?? TestEnv.Create(), time);
    }

    /// <summary>Sends a request through router, handler and response encoding, exactly as the host does.</summary>
    /// <param name="request">The request.</param>
    /// <returns>The response.</returns>
    public async Task<TestResponse> InvokeAsync(TestRequest request)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var url = request.Url.Contains("://", StringComparison.Ordinal) ? request.Url : "https://test.local" + (request.Url.StartsWith('/') ? request.Url : "/" + request.Url);
        var path = url[(url.IndexOf('/', url.IndexOf("://", StringComparison.Ordinal) + 3))..];
        var q = path.IndexOfAny(['?', '#']);
        var routePath = q < 0 ? path : path[..q];
        var headers = new HeadersCollection();
        if (request.Headers is not null)
        {
            foreach (var (k, v) in request.Headers) headers.Add(k, v);
        }

        var frame = FrameCodec.EncodeRequest(request.Method, url, headers, request.Body is null ? [] : Encoding.UTF8.GetBytes(request.Body));
        var route = Entry.Route(request.Method, routePath);
        byte[] response;
        if (route >= 0 && (route & 1) == 1) response = Entry.TakeResult(await Entry.HandleFetchAsync(route, _envHandle, 0, frame, null).ConfigureAwait(false));
        else response = Entry.HandleFetch(route, _envHandle, 0, frame);
        var decoded = FrameCodec.DecodeResponse(response);
        return new TestResponse(decoded.Status, decoded.Headers, decoded.Body);
    }

    /// <summary>Fires a cron event at every handler registered for the expression, as the platform does.</summary>
    /// <param name="cron">The cron expression of a <c>[CronTrigger]</c>.</param>
    /// <param name="scheduledTime">The scheduled time; defaults to now.</param>
    /// <returns>The number of handlers that ran.</returns>
    /// <exception cref="InvalidOperationException">No handler uses this expression.</exception>
    public async Task<int> InvokeScheduledAsync(string cron, DateTimeOffset? scheduledTime = null)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var handlers = Entry.Dispatcher.FindScheduled(cron);
        if (handlers.Length == 0) throw new InvalidOperationException($"No handler has the cron trigger '{cron}'.");
        var ms = (scheduledTime ?? ServiceDefaults.TimeProvider.GetUtcNow()).ToUnixTimeMilliseconds();
        foreach (var code in handlers)
        {
            if ((code & 1) == 1) await Entry.HandleScheduledAsync(code >> 1, _envHandle, 0, cron, ms, null).ConfigureAwait(false);
            else Entry.HandleScheduled(code >> 1, _envHandle, 0, cron, ms);
        }

        return handlers.Length;
    }

    /// <summary>Delivers a batch to the consumer of a queue and reports what it decided.</summary>
    /// <param name="queue">The queue name.</param>
    /// <param name="bodiesJson">The message bodies as JSON text.</param>
    /// <returns>The outcome.</returns>
    /// <exception cref="InvalidOperationException">No handler consumes the queue.</exception>
    public async Task<QueueOutcome> InvokeQueueAsync(string queue, params string[] bodiesJson)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var code = Entry.Dispatcher.FindQueue(queue);
        if (code < 0) throw new InvalidOperationException($"No handler consumes the queue '{queue}'.");
        var now = ServiceDefaults.TimeProvider.GetUtcNow().ToUnixTimeMilliseconds();
        var messages = string.Join(",", bodiesJson.Select((b, i) => $"{{\"id\":\"msg-{i}\",\"timestamp\":{now},\"attempts\":1,\"body\":{b}}}"));
        var frame = Encoding.UTF8.GetBytes($"{{\"queue\":{System.Text.Json.JsonSerializer.Serialize(queue)},\"messages\":[{messages}]}}");
        var bytes = (code & 1) == 1
            ? Entry.TakeResult(await Entry.HandleQueueAsync(code >> 1, _envHandle, 0, frame, null).ConfigureAwait(false))
            : Entry.HandleQueue(code >> 1, _envHandle, 0, frame);
        return QueueOutcome.Parse(Encoding.UTF8.GetString(bytes));
    }

    /// <summary>Gets the alarm a Durable Object of the test environment has set.</summary>
    /// <param name="binding">The env binding name of the namespace.</param>
    /// <param name="name">The object's name.</param>
    /// <returns>The alarm time, or <see langword="null"/> when none is set or the object does not exist.</returns>
    public DateTimeOffset? AlarmOf(string binding, string name) => Bridge.Find(binding, name) is { Alarm: >= 0 } s ? DateTimeOffset.FromUnixTimeMilliseconds((long)s.Alarm) : null;

    /// <summary>Fires the alarm of a Durable Object as the platform does: the alarm is cleared first, then <c>AlarmAsync</c> runs; a failure is rethrown (the platform would retry).</summary>
    /// <param name="binding">The env binding name of the namespace.</param>
    /// <param name="name">The object's name.</param>
    /// <param name="retryCount">The retry count to report.</param>
    /// <returns>A task that completes with the handler.</returns>
    /// <exception cref="InvalidOperationException">The object does not exist, or has no alarm and <paramref name="retryCount"/> is 0.</exception>
    public async Task FireAlarmAsync(string binding, string name, int retryCount = 0)
    {
        var state = Bridge.Find(binding, name) ?? throw new InvalidOperationException($"No Durable Object '{name}' exists in '{binding}'.");
        if (state.Alarm < 0 && retryCount == 0) throw new InvalidOperationException($"The Durable Object '{name}' has no alarm."); // a retry needs none: the platform keeps retrying a failed alarm on its own
        state.Alarm = -1;
        await Cloudflare.Workers.Internal.Entry.InitObjectAsync(state.ObjectHandle, null).ConfigureAwait(false);
        await Cloudflare.Workers.Internal.Entry.ObjectAlarmAsync(state.ObjectHandle, retryCount, retryCount > 0, null).ConfigureAwait(false);
    }

    /// <summary>Runs SQL directly against a Durable Object's storage (a test arrangement or assertion).</summary>
    /// <param name="binding">The env binding name of the namespace.</param>
    /// <param name="name">The object's name.</param>
    /// <param name="sql">The SQL.</param>
    /// <returns>The first value of the first row, or <see langword="null"/>.</returns>
    public object? QueryObject(string binding, string name, string sql) =>
        (Bridge.Find(binding, name) ?? throw new InvalidOperationException($"No Durable Object '{name}' exists in '{binding}'.")).Sql.Execute(sql);

    /// <summary>Reads the JSON a Durable Object stored under a key-value storage key.</summary>
    /// <param name="binding">The env binding name of the namespace.</param>
    /// <param name="name">The object's name.</param>
    /// <param name="key">The key.</param>
    /// <returns>The JSON text, or <see langword="null"/>.</returns>
    public string? KvOfObject(string binding, string name, string key) => Bridge.Find(binding, name)?.Kv.GetValueOrDefault(key);

    /// <summary>Delivers a raw batch frame (UTF-8 bytes) to the consumer of a queue and returns the instruction text the host would receive (<c>ok</c>/<c>error</c> and the decisions): for frames the host would never build, such as malformed JSON.</summary>
    /// <param name="queue">The queue name.</param>
    /// <param name="frame">The frame bytes.</param>
    /// <returns>The instruction text.</returns>
    public async Task<string> InvokeQueueFrameAsync(string queue, byte[] frame)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        var code = Entry.Dispatcher.FindQueue(queue);
        if (code < 0) throw new InvalidOperationException($"No handler consumes the queue '{queue}'.");
        var bytes = (code & 1) == 1
            ? Entry.TakeResult(await Entry.HandleQueueAsync(code >> 1, _envHandle, 0, frame, null).ConfigureAwait(false))
            : Entry.HandleQueue(code >> 1, _envHandle, 0, frame);
        return Encoding.UTF8.GetString(bytes);
    }

    /// <summary>Restores the previous host bridge and time provider.</summary>
    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (_previousBridge is not null) HostBridge.Current = _previousBridge;
        ServiceDefaults.TimeProvider = _previousTime;
    }

    private static IHostBridge? TryGetCurrent()
    {
        try
        {
            return HostBridge.Current;
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

}

/// <summary>What a queue consumer decided about a delivered batch.</summary>
/// <param name="Failed">The handler threw (the platform would retry the unacknowledged messages).</param>
/// <param name="AckedAll"><c>AckAll</c> was called.</param>
/// <param name="RetriedAll"><c>RetryAll</c> was called.</param>
/// <param name="Acked">Indexes of messages acknowledged one by one.</param>
/// <param name="Retried">Indexes of messages retried one by one, with their delay (or <see langword="null"/>).</param>
public sealed record QueueOutcome(bool Failed, bool AckedAll, bool RetriedAll, IReadOnlyList<int> Acked, IReadOnlyDictionary<int, TimeSpan?> Retried)
{
    /// <summary>Gets whether message <paramref name="index"/> ends up acknowledged by the platform's rules: explicit ack, or no retry and no failure.</summary>
    /// <param name="index">The message index.</param>
    /// <returns>True when acknowledged.</returns>
    public bool IsAcked(int index) => Acked.Contains(index) || (!Failed && !RetriedAll && !Retried.ContainsKey(index)) || (AckedAll && !Retried.ContainsKey(index));

    /// <summary>Parses the instruction lines the generated consumer returns to the host (<c>ok</c> or <c>error</c>, then one decision per line).</summary>
    /// <param name="text">The instructions.</param>
    /// <returns>The outcome.</returns>
    public static QueueOutcome Parse(string text)
    {
        var lines = text.Split('\n');
        var acked = new List<int>();
        var retried = new Dictionary<int, TimeSpan?>();
        bool ackAll = false, retryAll = false;
        foreach (var line in lines.Skip(1))
        {
            var parts = line.Split('\t');
            switch (parts[0])
            {
                case "ackAll": ackAll = true; break;
                case "retryAll": retryAll = true; break;
                case "ack": acked.Add(int.Parse(parts[1], System.Globalization.CultureInfo.InvariantCulture)); break;
                case "retry": retried[int.Parse(parts[1], System.Globalization.CultureInfo.InvariantCulture)] = parts[2] == "-" ? null : TimeSpan.FromSeconds(long.Parse(parts[2], System.Globalization.CultureInfo.InvariantCulture)); break;
            }
        }

        return new QueueOutcome(lines[0] == "error", ackAll, retryAll, acked, retried);
    }
}
