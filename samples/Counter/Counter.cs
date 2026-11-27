namespace CounterApp;

/// <summary>
/// A counter Durable Object: SQL storage for the count, key-value storage for bookkeeping, an alarm that resets the count, RPC methods (synchronous and
/// asynchronous) and a <c>fetch</c> handler. It also calls other counters and an upstream URL, which is what the nested-call tests exercise (DEC-73).
/// </summary>
[DurableObject]
public partial class Counter(DurableObjectState state, Env env, IFetch fetch, ILogger<Counter> logger) : DurableObject(state)
{
    /// <summary>Creates the table once and counts how often the object was initialised (it must be exactly once per object, DEC-74).</summary>
    protected override ValueTask OnInitAsync()
    {
        _activation = IsolateInfo.NextActivation();
#if CFW_PERF_NOSQL
        // Measurement build only (-p:CfwPerfNoSql=true, DO cold-start decision data): no storage use in the first event; only /do-first-nosql works.
        return ValueTask.CompletedTask;
#endif
        State.Storage.Sql.Exec("CREATE TABLE IF NOT EXISTS counts(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
        State.Storage.Sql.Exec("INSERT OR IGNORE INTO counts(id, n) VALUES (1, 0)");
        State.Storage.Sql.Exec("CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, score REAL, data BLOB)");
        State.Storage.Kv.PutJson("inits", (Inits() + 1).ToString(System.Globalization.CultureInfo.InvariantCulture));
        return ValueTask.CompletedTask;
    }

    private int _activation;

#if CFW_PERF_NOSQL
    /// <summary>Measurement build only: one asynchronous RPC with no storage use.</summary>
    public ValueTask<int> PingAsync() => ValueTask.FromResult(1);
#endif

    /// <summary>The isolate this object runs in and how many objects were activated in it so far, counting this one (deployed tests: 1 means a fresh isolate; a Worker and its object share an isolate when the ids are equal).</summary>
    public string Isolate() => $"{IsolateInfo.Id}|{_activation}";

    /// <summary>Counts the initialisations (exactly one per object).</summary>
    public int Inits() => State.Storage.Kv.GetJson("inits") is { } json ? int.Parse(json, System.Globalization.CultureInfo.InvariantCulture) : 0;

    /// <summary>Adds to the count and returns the new value (asynchronous RPC).</summary>
    public ValueTask<long> IncrementAsync(long by = 1) =>
        ValueTask.FromResult(State.Storage.Sql.Exec("UPDATE counts SET n = n + ?1 WHERE id = 1 RETURNING n", by).Scalar<long>());

    /// <summary>Adds one and reports <c>count|isolate|activation</c> in the same call: the cold-start measurements (PT-COLD-DO) need the isolate facts without a second RPC.</summary>
    public ValueTask<string> IncrementWithIsolateAsync()
    {
        var count = State.Storage.Sql.Exec("UPDATE counts SET n = n + 1 WHERE id = 1 RETURNING n").Scalar<long>();
        return ValueTask.FromResult($"{count}|{IsolateInfo.Id}|{_activation}");
    }

    /// <summary>Reads the count (synchronous RPC: no lock, no linger).</summary>
    public long Get() => State.Storage.Sql.Exec("SELECT n FROM counts WHERE id = 1").Scalar<long>();

    /// <summary>Adds to the count after a delay (a .NET timer inside the object).</summary>
    public async Task<long> IncrementSlowAsync(long by, int milliseconds)
    {
        await Task.Delay(milliseconds);
        return State.Storage.Sql.Exec("UPDATE counts SET n = n + ?1 WHERE id = 1 RETURNING n", by).Scalar<long>();
    }

    /// <summary>Adds a note (SQL with bound values; the new id comes back from RETURNING).</summary>
    public long AddNote(string text, double? score = null) =>
        State.Storage.Sql.Exec("INSERT INTO notes(text, score, data) VALUES (?1, ?2, ?3) RETURNING id", text, score is { } s ? s : D1Value.Null, System.Text.Encoding.UTF8.GetBytes(text)).Scalar<long>();

    /// <summary>All notes, mapped with the generated row mapper.</summary>
    public Note[] Notes() => State.Storage.Sql.Exec("SELECT id, text, score, data FROM notes ORDER BY id").ToArray<Note>();

    /// <summary>One note: fails when the id does not match exactly one row.</summary>
    public Note NoteOne(long id) => State.Storage.Sql.Exec("SELECT id, text, score, data FROM notes WHERE id = ?1", id).One<Note>();

    /// <summary>The column names of a note query, also when it returns no rows.</summary>
    public string[] NoteColumns() => State.Storage.Sql.Exec("SELECT id, text, score FROM notes WHERE 0").ColumnNames;

    /// <summary>Rows read and written by an UPDATE of all notes.</summary>
    public int[] Touch()
    {
        var cursor = State.Storage.Sql.Exec("UPDATE notes SET score = COALESCE(score, 0) + 1");
        return [cursor.RowsRead, cursor.RowsWritten];
    }

    /// <summary>Raw rows of the notes as text (id|text|score|bytes), for the raw cursor.</summary>
    public string[] NotesRaw() => State.Storage.Sql.Exec("SELECT id, text, score, data FROM notes ORDER BY id").Raw().Select(r => string.Join("|", r.Select(v => v switch { null => "null", byte[] b => $"bytes{b.Length}", _ => v.ToString() }))).ToArray();

    /// <summary>Always throws (error mapping of RPC failures).</summary>
    public void Fail(string message) => throw new InvalidOperationException(message);

    /// <summary>Sets the count and a key-value entry in one transaction; with <paramref name="fail"/> the transaction is rolled back.</summary>
    public long SetBoth(long value, bool fail)
    {
        try
        {
            return State.Storage.TransactionSync(() =>
            {
                State.Storage.Sql.Exec("UPDATE counts SET n = ?1 WHERE id = 1", value);
                State.Storage.Kv.PutJson("last-set", value.ToString(System.Globalization.CultureInfo.InvariantCulture));
                if (fail) throw new InvalidOperationException("rollback requested");
                return value;
            });
        }
        catch (InvalidOperationException)
        {
            return -1;
        }
    }

    /// <summary>Tries to run an asynchronous body in a synchronous transaction (the runtime guard behind CFW0013): always throws, and the write inside the body is rolled back.</summary>
    /// <param name="mode"><c>object</c> hides the task behind <c>T = object</c> (the analyzer cannot see it); <c>task</c> passes a <c>Task</c> result (CFW0013 is suppressed here on purpose).</param>
    public long AsyncTransactionGuard(string mode)
    {
        if (mode == "object")
        {
            State.Storage.TransactionSync<object>(() =>
            {
                State.Storage.Sql.Exec("UPDATE counts SET n = 777 WHERE id = 1");
                return Task.FromResult(1);
            });
        }
        else
        {
#pragma warning disable CFW0013
            State.Storage.TransactionSync(() => Task.FromResult(1));
#pragma warning restore CFW0013
        }

        return Get();
    }

    /// <summary>Reads a key-value entry as JSON text (null when absent).</summary>
    public string? KvGet(string key) => State.Storage.Kv.GetJson(key);

    /// <summary>Lists the key-value keys with a prefix.</summary>
    public string[] KvKeys(string prefix) => State.Storage.Kv.List(prefix).Select(e => e.Key).ToArray();

    /// <summary>Schedules the alarm.</summary>
    public async Task ScheduleAlarmAsync(int milliseconds) => await State.Storage.SetAlarmAsync(DateTimeOffset.UtcNow.AddMilliseconds(milliseconds));

    /// <summary>Reads the alarm time as Unix milliseconds (-1 when none).</summary>
    public async Task<long> AlarmTimeAsync() => await State.Storage.GetAlarmAsync() ?? -1;

    /// <summary>Cancels the alarm.</summary>
    public async Task CancelAlarmAsync() => await State.Storage.DeleteAlarmAsync();

    /// <summary>Counts the alarms that fired.</summary>
    public int Alarms() => State.Storage.Kv.GetJson("alarms") is { } json ? int.Parse(json, System.Globalization.CultureInfo.InvariantCulture) : 0;

    /// <summary>Makes the next alarm deliveries fail: while the retry count is below <paramref name="failures"/> the alarm handler throws (the platform retries it).</summary>
    public void FailAlarmsUntil(int failures) => State.Storage.Kv.PutJson("alarm-failures", failures.ToString(System.Globalization.CultureInfo.InvariantCulture));

    /// <summary>Resets the count when the alarm fires and records it.</summary>
    public override ValueTask AlarmAsync(AlarmInfo info)
    {
        if (State.Storage.Kv.GetJson("alarm-failures") is { } failures && info.RetryCount < int.Parse(failures, System.Globalization.CultureInfo.InvariantCulture))
        {
            throw new InvalidOperationException($"alarm failure on purpose (retry {info.RetryCount})");
        }

        State.Storage.Sql.Exec("UPDATE counts SET n = 0 WHERE id = 1");
        State.Storage.Kv.PutJson("alarms", (Alarms() + 1).ToString(System.Globalization.CultureInfo.InvariantCulture));
        logger.LogInformation("Alarm fired (retry {RetryCount}), count reset", info.RetryCount);
        return ValueTask.CompletedTask;
    }

    /// <summary>Fetches a URL from inside the object (an awaited host call in a Durable Object).</summary>
    public async Task<string> FetchUpstreamAsync(string url)
    {
        if (url.Length == 0) return "up"; // no upstream: a call with no I/O of its own (cold-start measurements)
        var response = await fetch.FetchAsync(url);
        return await response.ReadAsStringAsync();
    }

    /// <summary>Fetches a URL and reports the status with this object's isolate and activation number: <c>status|isolate|activation</c>.</summary>
    public async Task<string> FetchInfoAsync(string url)
    {
        var response = await fetch.FetchAsync(url);
        return $"{response.Status}|{IsolateInfo.Id}|{_activation}";
    }

    /// <summary>Calls the next counter of a chain (Durable Object to Durable Object, the same isolate under <c>cf dev</c>) and fetches the URL at the end.</summary>
    public async Task<string> ChainAsync(string prefix, int depth, string url)
    {
        if (depth == 0) return await FetchUpstreamAsync(url);
        return $"{depth}>" + await env.Counters.GetByName($"{prefix}-{depth - 1}").ChainAsync(prefix, depth - 1, url);
    }

    /// <summary>Calls several counters at once (<c>Task.WhenAll</c> of outbound calls from one invocation).</summary>
    public async Task<string[]> ParallelAsync(string prefix, int count, string url)
    {
        var tasks = Enumerable.Range(0, count).Select(i => env.Counters.GetByName($"{prefix}-p{i}").FetchUpstreamAsync(url).AsTask());
        return await Task.WhenAll(tasks);
    }

    /// <summary>Answers <c>GET /stats</c> with the object's own statistics (the <c>fetch</c> event).</summary>
    public override ValueTask<WorkerResponse> FetchAsync(WorkerRequest request)
    {
        var response = request.CreateResponse();
        if (request.Path.EndsWith("/parent", StringComparison.Ordinal))
        {
            // The host's lending header is internal: managed code never sees it, whatever a client sent.
            response.WriteString(request.Headers["x-cfw-parent"] ?? "none");
            return ValueTask.FromResult(response);
        }

        response.WriteAsJson(new CounterStats(Get(), Inits(), Alarms(), State.Id));
        return ValueTask.FromResult(response);
    }
}

/// <summary>Identifies the isolate: an id created on first use inside a request (never at module scope) and the number of requests and activations it has served.</summary>
public static class IsolateInfo
{
    private static string? s_id;
    private static int s_requests;
    private static int s_activations;

    /// <summary>Gets the isolate id.</summary>
    public static string Id => s_id ??= Guid.NewGuid().ToString("N")[..8];

    /// <summary>Counts a request of this isolate and returns the new count (1 for the first request of a fresh isolate).</summary>
    public static int NextRequest() => ++s_requests;

    /// <summary>Counts an object activation in this isolate and returns the new count.</summary>
    public static int NextActivation() => ++s_activations;
}
