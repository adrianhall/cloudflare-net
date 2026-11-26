using System.Text.Json;
using Cloudflare.Workers.Http;
using Cloudflare.Workers.Internal;
using Cloudflare.Workers.Logging;

namespace Cloudflare.Workers.Testing;

/// <summary>One captured log line.</summary>
/// <param name="Level">The level the host received.</param>
/// <param name="Json">The raw JSON line.</param>
public sealed record CapturedLog(LogLevel Level, string Json)
{
    /// <summary>Gets the parsed entry.</summary>
    public JsonElement Entry => JsonDocument.Parse(Json).RootElement;

    /// <summary>Gets the rendered message.</summary>
    public string Message => Entry.GetProperty("msg").GetString() ?? string.Empty;
}

/// <summary>The fake JavaScript host: environment values, <c>fetch</c> through a <see cref="Testing.FakeFetch"/>, captured logs and the D1 fakes.</summary>
public sealed class TestHostBridge : IHostBridge
{
    private readonly Dictionary<int, TestEnv> _envs = [];
    private int _nextEnv;
    private int _nextFetch;
    private readonly List<CapturedLog> _logs = [];

    /// <summary>Gets the scripted outbound HTTP.</summary>
    public FakeFetch Fetch { get; } = new();

    /// <summary>Gets the log lines written so far.</summary>
    public IReadOnlyList<CapturedLog> Logs => _logs;

    internal int RegisterEnv(TestEnv env)
    {
        _envs[++_nextEnv] = env;
        return _nextEnv;
    }

    /// <inheritdoc/>
    public Task<byte[]> FetchAsync(string url, string method, string headers, byte[]? body, string redirect, int controllerId)
    {
        _ = redirect;
        _ = controllerId;
        _nextFetch++;
        var collection = new HeadersCollection();
        foreach (var line in headers.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var colon = line.IndexOf(':');
            if (colon > 0) collection.Add(line[..colon], line[(colon + 1)..]);
        }

        var response = Fetch.Handle(new FakeFetchRequest(url, method, collection, body ?? []));
        var responseHeaders = new HeadersCollection();
        if (response.Headers is not null)
        {
            foreach (var (k, v) in response.Headers) responseHeaders.Add(k, v);
        }

        return Task.FromResult(FrameCodec.EncodeResponse(response.Status, responseHeaders, System.Text.Encoding.UTF8.GetBytes(response.Body)));
    }

    /// <inheritdoc/>
    public void AbortFetch(int controllerId)
    {
    }

    /// <inheritdoc/>
    public string? GetEnvString(int envHandle, string name) => _envs[envHandle].Strings.GetValueOrDefault(name);

    /// <inheritdoc/>
    public void Log(LogLevel level, string line) => _logs.Add(new CapturedLog(level, line));

    private D1Fake Database(int envHandle, string binding) =>
        _envs[envHandle].Databases.TryGetValue(binding, out var db) ? db : throw new InvalidOperationException($"The test environment has no D1 database bound as '{binding}'.");

    /// <inheritdoc/>
    public Task<int> D1StartAsync(int envHandle, string binding, byte[] request) => Task.FromResult(Database(envHandle, binding).Start(request));

    /// <inheritdoc/>
    public Task<int> BindingStartAsync(int envHandle, string kind, string binding, byte[] request)
    {
        var headLength = (int)System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(request);
        using var document = JsonDocument.Parse(request.AsMemory(4, headLength));
        var body = request[(4 + headLength)..];
        var env = _envs[envHandle];
        try
        {
            var (head, bytes) = kind switch
            {
                "kv" => (env.Kv.TryGetValue(binding, out var kv) ? kv : throw new InvalidOperationException($"The test environment has no KV namespace bound as '{binding}'.")).Handle(document.RootElement, body),
                "r2" => (env.Buckets.TryGetValue(binding, out var r2) ? r2 : throw new InvalidOperationException($"The test environment has no R2 bucket bound as '{binding}'.")).Handle(document.RootElement, body),
                "queue" => (env.Queues.TryGetValue(binding, out var q) ? q : throw new InvalidOperationException($"The test environment has no queue bound as '{binding}'.")).Handle(document.RootElement, body),
                _ => throw new InvalidOperationException($"Unknown binding kind '{kind}'."),
            };
            return Task.FromResult(D1Fake.Store(new D1Fake.FakeResult { Schema = System.Text.Encoding.UTF8.GetBytes(head), Body = bytes }));
        }
        catch (InvalidOperationException e)
        {
            // Like the real host, a failure is an answer, not a rejection.
            return Task.FromResult(D1Fake.Store(new D1Fake.FakeResult { Schema = System.Text.Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new Dictionary<string, string> { ["error"] = e.Message })), Body = [] }));
        }
    }

    /// <inheritdoc/>
    public byte[] TakeSchema(int id) => D1Fake.Result(id).Schema;

    /// <inheritdoc/>
    public byte[] TakeBytes(int id) => D1Fake.Result(id).Body ?? throw new InvalidOperationException("No JSON body for this result.");

    /// <inheritdoc/>
    public int[] TakeI32(int id, int column) => D1Fake.Result(id).Ints[column];

    /// <inheritdoc/>
    public double[] TakeF64(int id, int column) => D1Fake.Result(id).Doubles[column];

    /// <inheritdoc/>
    public string[] TakeStr(int id, int column) => D1Fake.Result(id).Strings[column];

    /// <inheritdoc/>
    public void ReleaseResult(int id) => D1Fake.Release(id);
}
