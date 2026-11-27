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
        foreach (var (_, (fullName, simulator)) in env.Workflows) simulator.Bind(fullName, _nextEnv);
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

    // ---- Durable Objects ----
    private readonly Dictionary<int, FakeObjectState> _states = [];
    private readonly Dictionary<(string Binding, string Id), FakeObjectState> _objects = [];
    private int _nextState;

    internal FakeObjectState State(int handle) => _states.TryGetValue(handle, out var s) ? s : throw new InvalidOperationException($"No Durable Object state {handle}.");

    /// <summary>Gets the stored state of a Durable Object of the test environment, creating the object (and running <c>OnInitAsync</c>) when it does not exist yet.</summary>
    internal async Task<FakeObjectState> ObjectAsync(int envHandle, string binding, bool isName, string value)
    {
        var env = _envs[envHandle];
        if (!env.Objects.TryGetValue(binding, out var className)) throw new InvalidOperationException($"The test environment has no Durable Object namespace bound as '{binding}' (TestEnv.WithDurableObject<T>).");
        var hex = isName ? FakeObjectState.HexOfName(value) : value;
        if (!_objects.TryGetValue((binding, hex), out var state))
        {
            state = new FakeObjectState(++_nextState, hex);
            _states[state.Handle] = state;
            _objects[(binding, hex)] = state;
            var typeId = Entry.ObjectDispatcher.FindObjectType(className);
            if (typeId < 0) throw new InvalidOperationException($"{className} is not a [DurableObject] class of the Worker under test.");
            state.ObjectHandle = Entry.CreateObject(typeId, state.Handle, envHandle);
        }

        await Entry.InitObjectAsync(state.ObjectHandle, null).ConfigureAwait(false);
        return state;
    }

    /// <summary>Gets the stored state of an existing object (a test arrangement or assertion).</summary>
    internal FakeObjectState? Find(string binding, string name) => _objects.GetValueOrDefault((binding, FakeObjectState.HexOfName(name)));

    /// <inheritdoc/>
    public string DoStateId(int stateHandle) => State(stateHandle).IdHex;

    /// <inheritdoc/>
    public int DoSqlExec(int stateHandle, byte[] request) => State(stateHandle).Sql.Start(request);

    /// <inheritdoc/>
    public string? DoKvGet(int stateHandle, string key) => State(stateHandle).Kv.GetValueOrDefault(key);

    /// <inheritdoc/>
    public void DoKvPut(int stateHandle, string key, string json) => State(stateHandle).Kv[key] = json;

    /// <inheritdoc/>
    public bool DoKvDelete(int stateHandle, string key) => State(stateHandle).Kv.Remove(key);

    /// <inheritdoc/>
    public string DoKvList(int stateHandle, string? prefix, int limit) => State(stateHandle).KvList(prefix, limit);

    /// <inheritdoc/>
    public void DoTransactionSync(int stateHandle, Action body) => State(stateHandle).Transaction(body);

    /// <inheritdoc/>
    public Task<double> DoAlarmGetAsync(int stateHandle) => Task.FromResult(State(stateHandle).Alarm);

    /// <inheritdoc/>
    public Task DoAlarmSetAsync(int stateHandle, double unixMilliseconds)
    {
        State(stateHandle).Alarm = unixMilliseconds;
        return Task.CompletedTask;
    }

    /// <inheritdoc/>
    public Task DoAlarmDeleteAsync(int stateHandle)
    {
        State(stateHandle).Alarm = -1;
        return Task.CompletedTask;
    }

    /// <inheritdoc/>
    public Task DoDeleteAllAsync(int stateHandle)
    {
        var s = State(stateHandle);
        s.Kv.Clear();
        s.Alarm = -1;
        s.Sql.Execute("PRAGMA writable_schema = 1; DELETE FROM sqlite_master WHERE type IN ('table','index','trigger'); PRAGMA writable_schema = 0;");
        return Task.CompletedTask;
    }

    /// <inheritdoc/>
    public string DoIdString(int envHandle, string binding, string name) => FakeObjectState.HexOfName(name);

    /// <inheritdoc/>
    public string DoNewId(int envHandle, string binding, string? jurisdiction) => Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    /// <inheritdoc/>
    public async Task<string> DoRpcAsync(int envHandle, string binding, bool isName, string value, string? locationHint, int methodId, string argsJson)
    {
        var state = await ObjectAsync(envHandle, binding, isName, value).ConfigureAwait(false);
        var objects = Entry.ObjectDispatcher;
        return Entry.IsRpcAsync(state.ObjectHandle, methodId)
            ? await Entry.InvokeObjectAsync(state.ObjectHandle, methodId, argsJson, null).ConfigureAwait(false)
            : Entry.InvokeObject(state.ObjectHandle, methodId, argsJson);
    }

    /// <inheritdoc/>
    public async Task<int> DoFetchAsync(int envHandle, string binding, bool isName, string value, string? locationHint, byte[] requestFrame)
    {
        var state = await ObjectAsync(envHandle, binding, isName, value).ConfigureAwait(false);
        var id = await Entry.ObjectFetchAsync(state.ObjectHandle, requestFrame, null).ConfigureAwait(false);
        return D1Fake.Store(new D1Fake.FakeResult { Schema = [], Body = Entry.TakeResult(id) });
    }

    /// <inheritdoc/>
    public async Task<int> ServiceFetchAsync(int envHandle, string binding, byte[] requestFrame)
    {
        if (!_envs[envHandle].Services.TryGetValue(binding, out var service)) throw new InvalidOperationException($"The test environment has no service bound as '{binding}'.");
        var request = FrameCodec.DecodeRequest(requestFrame);
        var headers = request.Headers.ToDictionary(h => h.Key, h => h.Value, StringComparer.OrdinalIgnoreCase);
        var response = await service.HandleAsync(new TestRequest(request.Method, request.Url, request.Body.Length == 0 ? null : System.Text.Encoding.UTF8.GetString(request.Body), headers)).ConfigureAwait(false);
        return D1Fake.Store(new D1Fake.FakeResult { Schema = [], Body = FrameCodec.EncodeResponse(response.Status, response.Headers, response.Body) });
    }

    /// <inheritdoc/>
    public Task<string> WorkflowStepAsync(int stepHandle, string op, string name, string argsJson, int callbackId) => WorkflowSimulator.StepAsync(stepHandle, op, name, argsJson, callbackId);

    /// <inheritdoc/>
    public Task<string> WorkflowClientAsync(int envHandle, string binding, string op, string argsJson) =>
        (_envs[envHandle].Workflows.TryGetValue(binding, out var workflow) ? workflow.Simulator : throw new InvalidOperationException($"The test environment has no workflow bound as '{binding}'.")).ClientAsync(op, argsJson);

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
