using System.Globalization;
using Cloudflare.Workers.Bindings;

namespace Cloudflare.Workers.D1;

/// <summary>A D1 database binding. Create it through the generated <c>Env</c> (<c>[D1Database("app-db")]</c>).</summary>
public readonly struct D1Database
{
    /// <summary>The longest statement D1 accepts, in bytes of UTF-8 (100 KB).</summary>
    public const int MaxStatementBytes = 100_000;

    private readonly int _envHandle;
    private readonly string? _binding;

    /// <summary>Initializes a binding wrapper. For generated code.</summary>
    /// <param name="envHandle">The host handle of the platform <c>env</c>.</param>
    /// <param name="binding">The env binding name (for example <c>DB</c>).</param>
    [System.ComponentModel.EditorBrowsable(System.ComponentModel.EditorBrowsableState.Never)]
    public D1Database(int envHandle, string binding)
    {
        _envHandle = envHandle;
        _binding = binding;
    }

    internal int EnvHandle => _envHandle;

    internal string Binding => _binding ?? throw new MissingBindingException("The D1 database binding is not initialised.");

    /// <summary>Prepares a statement. No I/O happens until it is run.</summary>
    /// <param name="sql">The SQL text with <c>?</c> or <c>?NNN</c> parameters.</param>
    /// <returns>The statement.</returns>
    /// <exception cref="ArgumentException">The SQL is empty or longer than 100 KB (100,000 bytes of UTF-8), D1's limit for one statement.</exception>
    public D1Statement Prepare(string sql)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sql);
        var bytes = System.Text.Encoding.UTF8.GetByteCount(sql);
        if (bytes > MaxStatementBytes) throw new ArgumentException($"A D1 statement is at most {MaxStatementBytes} bytes (100 KB); this one has {bytes}. Bind values instead of inlining them, or split the statement.", nameof(sql));
        return new D1Statement(this, sql, []);
    }

    /// <summary>Runs statements in one round trip as one transaction: if one fails, none is applied.</summary>
    /// <param name="statements">The statements, all prepared on this database.</param>
    /// <param name="ct">Honoured only before the call is dispatched (the platform API cannot abort).</param>
    /// <returns>One result per statement, in order.</returns>
    /// <exception cref="D1Exception">A statement failed; <see cref="D1Exception.StatementIndex"/> says which when known.</exception>
    public async ValueTask<IReadOnlyList<D1Result>> BatchAsync(IEnumerable<D1Statement> statements, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(statements);
        var list = new List<(string Sql, D1Value[] Values)>();
        foreach (var s in statements)
        {
            if (s.Database.Binding != Binding || s.Database.EnvHandle != EnvHandle) throw new ArgumentException("All statements of a batch must be prepared on the same database.", nameof(statements));
            list.Add((s.Sql, s.Values));
        }

        if (list.Count == 0) return [];
        var response = await D1Client.ExecuteAsync(EnvHandle, Binding, D1Client.WriteRequest("batch", list), ct).ConfigureAwait(false);
        if (response.Results.Count != list.Count) throw new D1Exception($"The batch of {list.Count} statements returned {response.Results.Count} results.");
        return response.Results.ConvertAll(r => new D1Result(r));
    }

    /// <summary>Runs one or more semicolon-separated statements without parameters (schema changes, scripts). Not for user input.</summary>
    /// <param name="sql">The SQL text.</param>
    /// <param name="ct">Honoured only before the call is dispatched.</param>
    /// <returns>The number of statements executed and the duration.</returns>
    public async ValueTask<D1ExecResult> ExecAsync(string sql, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sql);
        var response = await D1Client.ExecuteAsync(EnvHandle, Binding, D1Client.WriteRequest("exec", [], sql), ct).ConfigureAwait(false);
        return response.Exec ?? throw new D1Exception("The host returned no exec result.");
    }
}

/// <summary>A prepared D1 statement with optional bound values. Statements are immutable: <see cref="Bind"/> returns a new one.</summary>
public readonly struct D1Statement
{
    private readonly D1Database _database;
    private readonly string? _sql;
    private readonly D1Value[]? _values;

    internal D1Statement(D1Database database, string sql, D1Value[] values)
    {
        _database = database;
        _sql = sql;
        _values = values;
    }

    internal D1Database Database => _database;

    internal string Sql => _sql ?? throw new InvalidOperationException("The statement is not initialised; use D1Database.Prepare.");

    internal D1Value[] Values => _values ?? [];

    /// <summary>Binds values to the statement's parameters, replacing earlier ones.</summary>
    /// <param name="values">At most 100 values.</param>
    /// <returns>A new statement.</returns>
    /// <exception cref="ArgumentException">More than 100 values (the D1 limit).</exception>
    public D1Statement Bind(params ReadOnlySpan<D1Value> values)
    {
        if (values.Length > D1Client.MaxBoundParameters) throw new ArgumentException($"A D1 statement takes at most {D1Client.MaxBoundParameters} bound parameters; got {values.Length.ToString(CultureInfo.InvariantCulture)}.", nameof(values));
        return new D1Statement(_database, Sql, values.ToArray());
    }

    private async ValueTask<D1ResultData> ExecuteAsync(CancellationToken ct)
    {
        var response = await D1Client.ExecuteAsync(_database.EnvHandle, _database.Binding, D1Client.WriteRequest("all", [(Sql, Values)]), ct).ConfigureAwait(false);
        return response.Results.Count == 1 ? response.Results[0] : throw new D1Exception("The host returned no result for the statement.");
    }

    /// <summary>Runs a write statement (or any statement) and returns its metadata.</summary>
    /// <param name="ct">Honoured only before the call is dispatched.</param>
    /// <returns>The metadata.</returns>
    public async ValueTask<D1RunResult> RunAsync(CancellationToken ct = default) => new((await ExecuteAsync(ct).ConfigureAwait(false)).Meta);

    /// <summary>Returns the first row mapped to <typeparamref name="T"/>, or <see langword="null"/> when there is none.</summary>
    /// <typeparam name="T">The mapped type (<c>[D1Row]</c>).</typeparam>
    /// <param name="ct">Honoured only before the call is dispatched.</param>
    /// <returns>The row or <see langword="null"/>.</returns>
    public async ValueTask<T?> FirstAsync<T>(CancellationToken ct = default)
        where T : IRowMapper<T>
    {
        var data = await ExecuteAsync(ct).ConfigureAwait(false);
        if (data.RowCount == 0) return default;
        var reader = new D1RowReader(data);
        reader.MoveTo(0);
        return T.Map(ref reader);
    }

    /// <summary>Returns every row mapped to <typeparamref name="T"/>.</summary>
    /// <typeparam name="T">The mapped type (<c>[D1Row]</c>).</typeparam>
    /// <param name="ct">Honoured only before the call is dispatched.</param>
    /// <returns>The rows and the metadata.</returns>
    public async ValueTask<D1Result<T>> AllAsync<T>(CancellationToken ct = default)
        where T : IRowMapper<T>
    {
        var data = await ExecuteAsync(ct).ConfigureAwait(false);
        return new D1Result<T>(data.MapAll<T>(), data.Meta);
    }

    /// <summary>Returns the rows as plain values, optionally with the column names.</summary>
    /// <param name="columnNames">Whether to return the column names.</param>
    /// <param name="ct">Honoured only before the call is dispatched.</param>
    /// <returns>The raw result.</returns>
    public async ValueTask<D1RawResult> RawAsync(bool columnNames = false, CancellationToken ct = default)
    {
        var data = await ExecuteAsync(ct).ConfigureAwait(false);
        var width = data.Columns.Length;
        var rows = new List<D1Value[]>(data.RowCount);
        for (var r = 0; r < data.RowCount; r++)
        {
            var row = new D1Value[width];
            for (var c = 0; c < width; c++) row[c] = data.Cells[(r * width) + c].ToValue();
            rows.Add(row);
        }

        return new D1RawResult(columnNames ? data.Columns : null, rows, data.Meta);
    }

    /// <summary>Returns the first column of the first row, for example <c>SELECT COUNT(*)</c>.</summary>
    /// <typeparam name="T"><see cref="long"/>, <see cref="int"/>, <see cref="double"/>, <see cref="string"/>, <see cref="bool"/>, <see cref="byte"/> array, <see cref="DateTimeOffset"/> or <see cref="Guid"/>, or the nullable form.</typeparam>
    /// <param name="ct">Honoured only before the call is dispatched.</param>
    /// <returns>The value. A nullable <typeparamref name="T"/> yields <see langword="null"/> for no row or NULL.</returns>
    /// <exception cref="D1Exception">There is no row (or the value is NULL) and <typeparamref name="T"/> is not nullable, or the value does not fit.</exception>
    public async ValueTask<T> FirstValueAsync<T>(CancellationToken ct = default)
    {
        var data = await ExecuteAsync(ct).ConfigureAwait(false);
        return D1Scalar.Read<T>(data);
    }
}

/// <summary>The scalar conversion of <c>FirstValueAsync&lt;T&gt;</c> and <c>SqlCursor.Scalar&lt;T&gt;</c>: first column of the first row.</summary>
internal static class D1Scalar
{
    internal static T Read<T>(D1ResultData data)
    {
        var nullable = default(T) is null;
        if (data.RowCount == 0 || data.Columns.Length == 0)
        {
            return nullable ? default! : throw new D1Exception("The query returned no rows.");
        }

        var cell = data.Cells[0];
        if (cell.Kind == D1CellKind.Null)
        {
            return nullable ? default! : throw new D1Exception("The first value is NULL.");
        }

        var mini = new D1ResultData([data.Columns[0]], 1, [cell], data.Meta);
        var reader = new D1RowReader(mini);
        reader.MoveTo(0);
        var c = data.Columns[0];
        object? value =
            typeof(T) == typeof(long) || typeof(T) == typeof(long?) ? reader.GetInt64(c) :
            typeof(T) == typeof(int) || typeof(T) == typeof(int?) ? reader.GetInt32(c) :
            typeof(T) == typeof(double) || typeof(T) == typeof(double?) ? reader.GetDouble(c) :
            typeof(T) == typeof(string) ? reader.GetString(c) :
            typeof(T) == typeof(bool) || typeof(T) == typeof(bool?) ? reader.GetBoolean(c) :
            typeof(T) == typeof(byte[]) ? reader.GetBytes(c) :
            typeof(T) == typeof(DateTimeOffset) || typeof(T) == typeof(DateTimeOffset?) ? reader.GetDateTimeOffset(c) :
            typeof(T) == typeof(Guid) || typeof(T) == typeof(Guid?) ? reader.GetGuid(c) :
            throw new NotSupportedException($"A scalar of type {typeof(T).Name} is not supported.");
        return (T)value;
    }
}
