using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Cloudflare.Workers.D1;

namespace Cloudflare.Workers.DurableObjects;

/// <summary>The storage of a Durable Object: SQL, key-value, alarms and transactions.</summary>
public sealed class DurableObjectStorage
{
    private readonly int _state;

    internal DurableObjectStorage(int state)
    {
        _state = state;
        Sql = new SqlStorage(state);
        Kv = new KvStorage(state);
    }

    /// <summary>Gets the SQLite storage (synchronous).</summary>
    public SqlStorage Sql { get; }

    /// <summary>Gets the key-value storage (synchronous, JSON values).</summary>
    public KvStorage Kv { get; }

    /// <summary>Runs <paramref name="body"/> as one transaction over SQL and key-value writes: an exception rolls everything back. The delegate must be synchronous (<c>CFW0013</c>).</summary>
    /// <typeparam name="T">The result type.</typeparam>
    /// <param name="body">The synchronous body.</param>
    /// <returns>The body's result.</returns>
    /// <exception cref="InvalidOperationException">The delegate returns a <see cref="Task"/> or <see cref="ValueTask"/>: the transaction would end before the work does.</exception>
    public T TransactionSync<T>(Func<T> body)
    {
        ArgumentNullException.ThrowIfNull(body);
        if (IsTask(typeof(T))) throw AsyncBody();
        T result = default!;
        HostBridge.Current.DoTransactionSync(_state, () =>
        {
            result = body();
            if (result is Task or ValueTask || (result is not null && IsTask(result.GetType()))) throw AsyncBody();
        });
        return result;
    }

    private static bool IsTask(Type type) =>
        typeof(Task).IsAssignableFrom(type) || type == typeof(ValueTask) || (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(ValueTask<>));

    private static InvalidOperationException AsyncBody() =>
        new("The delegate of TransactionSync returned a Task or ValueTask. A transaction is synchronous: it ends when the delegate returns, so an async body would run outside it (CFW0013). Make the body synchronous.");

    /// <summary>Gets the time of the next alarm.</summary>
    /// <returns>Unix milliseconds, or <see langword="null"/> when none is set.</returns>
    public async ValueTask<long?> GetAlarmAsync()
    {
        var ms = await HostBridge.Current.DoAlarmGetAsync(_state).ConfigureAwait(false);
        return double.IsNaN(ms) || ms < 0 ? null : (long)ms;
    }

    /// <summary>Sets the alarm; a previous alarm is replaced.</summary>
    /// <param name="when">When the alarm fires.</param>
    /// <returns>A task that completes when the alarm is stored.</returns>
    public async ValueTask SetAlarmAsync(DateTimeOffset when) => await HostBridge.Current.DoAlarmSetAsync(_state, when.ToUnixTimeMilliseconds()).ConfigureAwait(false);

    /// <summary>Deletes the alarm.</summary>
    /// <returns>A task that completes when the alarm is gone.</returns>
    public async ValueTask DeleteAlarmAsync() => await HostBridge.Current.DoAlarmDeleteAsync(_state).ConfigureAwait(false);

    /// <summary>Deletes all data of the object, including the alarm.</summary>
    /// <returns>A task that completes when the data is gone.</returns>
    public async ValueTask DeleteAllAsync() => await HostBridge.Current.DoDeleteAllAsync(_state).ConfigureAwait(false);
}

/// <summary>The SQLite storage of a Durable Object.</summary>
public sealed class SqlStorage
{
    private readonly int _state;

    internal SqlStorage(int state) => _state = state;

    /// <summary>Runs a statement synchronously and reads its whole result.</summary>
    /// <param name="sql">The SQL with <c>?</c> or <c>?NNN</c> parameters.</param>
    /// <param name="bindings">The bound values (at most 100).</param>
    /// <returns>The cursor over the result.</returns>
    /// <exception cref="D1Exception">The statement failed.</exception>
    public SqlCursor Exec(string sql, params ReadOnlySpan<D1Value> bindings)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sql);
        if (bindings.Length > D1Client.MaxBoundParameters) throw new ArgumentException($"A statement takes at most {D1Client.MaxBoundParameters} bound values; this one has {bindings.Length}.", nameof(bindings));
        var request = D1Client.WriteRequest("all", [(sql, bindings.ToArray())]);
        var bridge = HostBridge.Current;
        var id = bridge.DoSqlExec(_state, request);
        try
        {
            var response = D1Client.Decode(bridge, id);
            return new SqlCursor(response.Results.Count > 0 ? response.Results[0] : new D1ResultData([], 0, [], D1Client.EmptyMeta));
        }
        finally
        {
            bridge.ReleaseResult(id);
        }
    }
}

/// <summary>The result of a SQL statement: a class (not a ref struct) so user code can keep it across awaits.</summary>
public sealed class SqlCursor
{
    private readonly D1ResultData _data;

    internal SqlCursor(D1ResultData data) => _data = data;

    /// <summary>Gets the column names (also for an empty result of a statement that returns rows).</summary>
    public string[] ColumnNames => _data.Columns;

    /// <summary>Gets the rows the statement read.</summary>
    public int RowsRead => _data.Meta.RowsRead;

    /// <summary>Gets the rows the statement wrote.</summary>
    public int RowsWritten => _data.Meta.RowsWritten;

    /// <summary>Maps every row with the generated <c>[D1Row]</c> mapper.</summary>
    /// <typeparam name="T">The mapped type.</typeparam>
    /// <returns>The rows.</returns>
    public T[] ToArray<T>()
        where T : IRowMapper<T> => _data.MapAll<T>().ToArray();

    /// <summary>Maps the one row of the result.</summary>
    /// <typeparam name="T">The mapped type.</typeparam>
    /// <returns>The row.</returns>
    /// <exception cref="InvalidOperationException">The result does not have exactly one row.</exception>
    public T One<T>()
        where T : IRowMapper<T> => _data.RowCount == 1 ? _data.MapAll<T>()[0] : throw new InvalidOperationException($"Expected exactly one row, got {_data.RowCount}.");

    /// <summary>Reads the first column of the first row (<c>long</c>, <c>int</c>, <c>double</c>, <c>string</c>, <c>bool</c>, <c>byte[]</c>, <c>DateTimeOffset</c>, <c>Guid</c> and nullable variants).</summary>
    /// <typeparam name="T">The value type.</typeparam>
    /// <returns>The value.</returns>
    public T Scalar<T>() => D1Scalar.Read<T>(_data);

    private static object RawNumber(double number)
    {
        if (number != Math.Floor(number)) return number;
        // An integer beyond 2^53 has already lost precision in the JSON number the platform produced: refuse it, as D1 does (read it as text instead).
        if (Math.Abs(number) >= 9007199254740992d) throw new D1Exception("A number of 2^53 or more in magnitude cannot be read exactly (the platform delivers numbers as JavaScript doubles, DEC-27); CAST it to TEXT in the query.");
        return (long)number;
    }

    /// <summary>Enumerates the rows as arrays of CLR values (<c>long</c>, <c>double</c>, <c>string</c>, <c>byte[]</c> or <see langword="null"/>).</summary>
    /// <exception cref="D1Exception">A number is 2^53 or more in magnitude (as for D1; a REAL that large is refused too, because the raw view cannot tell it from an integer).</exception>
    /// <returns>The rows.</returns>
    public IEnumerable<object?[]> Raw()
    {
        var width = _data.Columns.Length;
        for (var r = 0; r < _data.RowCount; r++)
        {
            var row = new object?[width];
            for (var c = 0; c < width; c++)
            {
                var cell = _data.Cells[(r * width) + c];
                row[c] = cell.Kind switch
                {
                    D1CellKind.Null => null,
                    D1CellKind.Number => RawNumber(cell.Number),
                    D1CellKind.Text => (string)cell.Reference!,
                    _ => (byte[])cell.Reference!,
                };
            }

            yield return row;
        }
    }
}

/// <summary>One entry of <see cref="KvStorage.List"/>.</summary>
/// <param name="Key">The key.</param>
/// <param name="Json">The stored JSON text.</param>
public sealed record KvEntry(string Key, string Json)
{
    /// <summary>Reads the value with source-generated JSON metadata.</summary>
    /// <typeparam name="T">The value type.</typeparam>
    /// <param name="typeInfo">The type info.</param>
    /// <returns>The value.</returns>
    public T? Read<T>(JsonTypeInfo<T> typeInfo) => JsonSerializer.Deserialize(Json, typeInfo);
}

/// <summary>The key-value storage of a Durable Object. Values are JSON text; writes take part in <see cref="DurableObjectStorage.TransactionSync{T}"/>.</summary>
public sealed class KvStorage
{
    private readonly int _state;

    internal KvStorage(int state) => _state = state;

    /// <summary>Reads a value.</summary>
    /// <typeparam name="T">The value type.</typeparam>
    /// <param name="key">The key.</param>
    /// <param name="typeInfo">Source-generated JSON metadata.</param>
    /// <returns>The value, or <see langword="default"/> when the key does not exist.</returns>
    public T? Get<T>(string key, JsonTypeInfo<T> typeInfo)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        return GetJson(key) is { } json ? JsonSerializer.Deserialize(json, typeInfo) : default;
    }

    /// <summary>Reads the stored JSON text of a key.</summary>
    /// <param name="key">The key.</param>
    /// <returns>The JSON text, or <see langword="null"/> when the key does not exist.</returns>
    public string? GetJson(string key)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        return HostBridge.Current.DoKvGet(_state, key);
    }

    /// <summary>Writes a value.</summary>
    /// <typeparam name="T">The value type.</typeparam>
    /// <param name="key">The key.</param>
    /// <param name="value">The value.</param>
    /// <param name="typeInfo">Source-generated JSON metadata.</param>
    public void Put<T>(string key, T value, JsonTypeInfo<T> typeInfo)
    {
        ArgumentNullException.ThrowIfNull(typeInfo);
        PutJson(key, JsonSerializer.Serialize(value, typeInfo));
    }

    /// <summary>Writes JSON text.</summary>
    /// <param name="key">The key.</param>
    /// <param name="json">The JSON text.</param>
    public void PutJson(string key, string json)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        ArgumentNullException.ThrowIfNull(json);
        using var _ = JsonDocument.Parse(json); // must be valid JSON
        HostBridge.Current.DoKvPut(_state, key, json);
    }

    /// <summary>Deletes a key.</summary>
    /// <param name="key">The key.</param>
    /// <returns>True when the key existed.</returns>
    public bool Delete(string key)
    {
        ArgumentException.ThrowIfNullOrEmpty(key);
        return HostBridge.Current.DoKvDelete(_state, key);
    }

    /// <summary>Lists entries in key order.</summary>
    /// <param name="prefix">Only keys with this prefix.</param>
    /// <param name="limit">At most this many entries.</param>
    /// <returns>The entries.</returns>
    public IReadOnlyList<KvEntry> List(string? prefix = null, int? limit = null)
    {
        var json = HostBridge.Current.DoKvList(_state, prefix, limit ?? -1);
        using var document = JsonDocument.Parse(json);
        return document.RootElement.EnumerateArray().Select(e => new KvEntry(e[0].GetString()!, e[1].GetString()!)).ToList();
    }
}
