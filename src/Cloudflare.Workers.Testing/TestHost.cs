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
    }

    /// <summary>Gets the host handle of the test environment (<c>new Env(host.EnvHandle)</c> builds the user's Env over it).</summary>
    public int EnvHandle => _envHandle;

    /// <summary>Gets the fake host (captured logs, scripted fetch).</summary>
    public TestHostBridge Bridge { get; }

    /// <summary>Gets the scripted outbound HTTP.</summary>
    public FakeFetch Fetch => Bridge.Fetch;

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
        if (route >= 0 && (route & 1) == 1) response = Entry.TakeResult(await Entry.HandleFetchAsync(route, _envHandle, 0, frame).ConfigureAwait(false));
        else response = Entry.HandleFetch(route, _envHandle, 0, frame);
        var decoded = FrameCodec.DecodeResponse(response);
        return new TestResponse(decoded.Status, decoded.Headers, decoded.Body);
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
