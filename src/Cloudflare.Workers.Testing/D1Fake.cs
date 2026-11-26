using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace Cloudflare.Workers.Testing;

/// <summary>How the fake transports a result to .NET: chosen by size like the real host, or forced by a test.</summary>
public enum D1TransportMode
{
    /// <summary>Small results as the array-row JSON frame, large ones (over 32 rows or 8 KB) as typed columns, like the real host.</summary>
    Automatic,

    /// <summary>Always the array-row JSON frame.</summary>
    Json,

    /// <summary>Always typed columns with a schema frame.</summary>
    Columns,
}

/// <summary>
/// A D1 database on <c>Microsoft.Data.Sqlite</c> (in memory) that speaks the same host protocol as the real host (DEC-71), so the .NET decoders, mappers and
/// error paths run unchanged. It applies <c>Migrations/*.sql</c> in file-name order and supports batch (one transaction) and meta.
/// <para>Known differences from D1 (a fake is not the platform): <c>duration</c> is 0 and <c>served_by_region</c> is null; <c>rows_read</c> counts the rows
/// returned, <c>rows_written</c> the rows changed (D1 counts index and scan work); error messages are SQLite's, without D1's <c>D1_ERROR</c> prefix;
/// batch failures report the failing statement's index (D1 does not); no read replication, sessions or bookmarks; no 100 KB statement or 2 MB row limits;
/// SQLite's version may differ from D1's. SQL semantics, type affinity and integer handling are the same engine's.</para>
/// </summary>
public sealed class D1Fake : IDisposable
{
    private const int LargeRowCount = 32;
    private const int LargeJsonBytes = 8192;
    private static readonly Dictionary<int, FakeResult> s_results = [];
    private static int s_nextId;
    private readonly SqliteConnection _connection;
    private bool _manualTransaction;

    /// <summary>Initializes an empty in-memory database.</summary>
    public D1Fake()
    {
        _connection = new SqliteConnection("Data Source=:memory:");
        _connection.Open();
    }

    /// <summary>Gets the transport the most recent result used (<see cref="D1TransportMode.Json"/> or <see cref="D1TransportMode.Columns"/>), or <see cref="D1TransportMode.Automatic"/> before any query.</summary>
    public D1TransportMode LastMode { get; private set; } = D1TransportMode.Automatic;

    /// <summary>Gets or sets how results are transported to .NET.</summary>
    public D1TransportMode Mode { get; set; } = D1TransportMode.Automatic;

    /// <summary>Applies every <c>*.sql</c> file of a directory in file-name order, once each (recorded in <c>d1_migrations</c>, like <c>cf d1 migrations apply</c>).</summary>
    /// <param name="directory">The migrations directory.</param>
    /// <returns>The names of the migrations applied by this call.</returns>
    public IReadOnlyList<string> ApplyMigrations(string directory)
    {
        Execute("CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)");
        var applied = new List<string>();
        foreach (var file in Directory.GetFiles(directory, "*.sql").OrderBy(f => Path.GetFileName(f), StringComparer.Ordinal))
        {
            var name = Path.GetFileName(file);
            using var check = _connection.CreateCommand();
            check.CommandText = "SELECT COUNT(*) FROM d1_migrations WHERE name = $n";
            check.Parameters.AddWithValue("$n", name);
            if ((long)check.ExecuteScalar()! > 0) continue;
            using var tx = _connection.BeginTransaction();
            using var run = _connection.CreateCommand();
            run.Transaction = tx;
            run.CommandText = File.ReadAllText(file);
            run.ExecuteNonQuery();
            using var record = _connection.CreateCommand();
            record.Transaction = tx;
            record.CommandText = "INSERT INTO d1_migrations(name) VALUES ($n)";
            record.Parameters.AddWithValue("$n", name);
            record.ExecuteNonQuery();
            tx.Commit();
            applied.Add(name);
        }

        return applied;
    }

    /// <summary>Runs SQL directly against the database (test setup and assertions); returns the first column of the first row, if any.</summary>
    /// <param name="sql">The SQL.</param>
    /// <returns>The scalar or <see langword="null"/>.</returns>
    public object? Execute(string sql)
    {
        using var command = _connection.CreateCommand();
        command.CommandText = sql;
        var value = command.ExecuteScalar();
        return value is DBNull ? null : value;
    }

    /// <inheritdoc/>
    public void Dispose() => _connection.Dispose();

    // ---------------------------------------------------------------- protocol

    internal sealed class FakeResult
    {
        internal byte[] Schema { get; set; } = [];

        internal byte[]? Body { get; set; }

        internal Dictionary<int, int[]> Ints { get; } = [];

        internal Dictionary<int, double[]> Doubles { get; } = [];

        internal Dictionary<int, string[]> Strings { get; } = [];
    }

    internal static FakeResult Result(int id) => s_results.TryGetValue(id, out var r) ? r : throw new InvalidOperationException($"No pending D1 result {id}.");

    internal static void Release(int id) => s_results.Remove(id);

    internal static int Store(FakeResult result)
    {
        s_results[++s_nextId] = result;
        return s_nextId;
    }

    /// <summary>Runs <paramref name="body"/> in one SQL transaction (the fake of <c>transactionSync</c>): an exception rolls the statements back and is rethrown.</summary>
    /// <param name="body">The synchronous body.</param>
    internal void TransactionSync(Action body)
    {
        if (_manualTransaction)
        {
            body(); // nested: part of the outer transaction
            return;
        }

        Execute("BEGIN");
        _manualTransaction = true;
        try
        {
            body();
            _manualTransaction = false;
            Execute("COMMIT");
        }
        catch
        {
            _manualTransaction = false;
            Execute("ROLLBACK");
            throw;
        }
    }

    internal int Start(byte[] request)
    {
        using var doc = JsonDocument.Parse(request);
        var root = doc.RootElement;
        var op = root.GetProperty("op").GetString();
        try
        {
            if (op == "exec")
            {
                var sql = root.GetProperty("sql").GetString()!;
                Execute(sql);
                var count = sql.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Length;
                return Store(new FakeResult { Schema = Encoding.UTF8.GetBytes($"exec\t{count}\t0") });
            }

            var statements = root.GetProperty("statements").EnumerateArray().ToList();
            var results = new List<(string[] Columns, List<object?[]> Rows, string Meta)>();
            using var tx = _manualTransaction ? null : _connection.BeginTransaction();
            for (var i = 0; i < statements.Count; i++)
            {
                try
                {
                    results.Add(RunStatement(tx, statements[i]));
                }
                catch (SqliteException e)
                {
                    tx?.Rollback();
                    return Store(Error(i, e.Message));
                }
            }

            tx?.Commit();
            return Store(Encode(results));
        }
        catch (SqliteException e)
        {
            return Store(Error(0, e.Message));
        }
    }

    private static FakeResult Error(int index, string message) =>
        new() { Schema = Encoding.UTF8.GetBytes($"error\t{index.ToString(CultureInfo.InvariantCulture)}\tSqliteException\t{message.Replace('\t', ' ').Replace('\n', ' ').Replace('\r', ' ')}") };

    private (string[] Columns, List<object?[]> Rows, string Meta) RunStatement(SqliteTransaction? tx, JsonElement statement)
    {
        using var command = _connection.CreateCommand();
        command.Transaction = tx;
        var sql = NumberPlaceholders(statement.GetProperty("sql").GetString()!);
        command.CommandText = sql;
        var index = 1;
        foreach (var p in statement.GetProperty("params").EnumerateArray())
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = "?" + index.ToString(CultureInfo.InvariantCulture);
            parameter.Value = ParamValue(p);
            command.Parameters.Add(parameter);
            index++;
        }

        var totalChangesBefore = TotalChanges(tx);
        var columns = new List<string>();
        var rows = new List<object?[]>();
        using (var reader = command.ExecuteReader())
        {
            for (var c = 0; c < reader.FieldCount; c++) columns.Add(reader.GetName(c));
            while (reader.Read())
            {
                var row = new object?[reader.FieldCount];
                for (var c = 0; c < row.Length; c++) row[c] = reader.IsDBNull(c) ? null : reader.GetValue(c);
                rows.Add(row);
            }
        }

        long changes = 0;
        long lastRowId = 0;
        using (var meta = _connection.CreateCommand())
        {
            meta.Transaction = tx;
            meta.CommandText = "SELECT changes(), last_insert_rowid()";
            using var mr = meta.ExecuteReader();
            mr.Read();
            // changes() reports the most recent write, also after a SELECT: use it only when this statement wrote (total_changes() moved), which also holds for
            // INSERT/UPDATE/DELETE … RETURNING (they return rows and still change them).
            changes = TotalChanges(tx) > totalChangesBefore ? mr.GetInt64(0) : 0;
            lastRowId = mr.GetInt64(1);
        }

        long size;
        using (var sizeCommand = _connection.CreateCommand())
        {
            sizeCommand.Transaction = tx;
            sizeCommand.CommandText = "SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()";
            size = Convert.ToInt64(sizeCommand.ExecuteScalar(), CultureInfo.InvariantCulture);
        }

        var metaJson = $"{{\"duration\":0,\"changes\":{changes},\"last_row_id\":{lastRowId},\"changed_db\":{(changes > 0 ? "true" : "false")},\"size_after\":{size},\"rows_read\":{rows.Count},\"rows_written\":{changes},\"served_by_region\":null,\"served_by_primary\":true}}";
        return (columns.ToArray(), rows, metaJson);
    }

    private long TotalChanges(SqliteTransaction? tx)
    {
        using var command = _connection.CreateCommand();
        command.Transaction = tx;
        command.CommandText = "SELECT total_changes()";
        return Convert.ToInt64(command.ExecuteScalar(), CultureInfo.InvariantCulture);
    }

    /// <summary>
    /// Microsoft.Data.Sqlite binds by name, so bare <c>?</c> placeholders get SQLite's own numbering (<c>?1</c>, <c>?2</c>…; a <c>?NNN</c> continues from NNN).
    /// String literals, quoted identifiers and comments are skipped.
    /// </summary>
    internal static string NumberPlaceholders(string sql)
    {
        var sb = new StringBuilder(sql.Length + 8);
        var next = 1;
        for (var i = 0; i < sql.Length; i++)
        {
            var c = sql[i];
            if (c is '\'' or '"' or '`')
            {
                var end = sql.IndexOf(c, i + 1);
                while (end >= 0 && end + 1 < sql.Length && sql[end + 1] == c) end = sql.IndexOf(c, end + 2);
                end = end < 0 ? sql.Length - 1 : end;
                sb.Append(sql, i, end - i + 1);
                i = end;
            }
            else if (c == '-' && i + 1 < sql.Length && sql[i + 1] == '-')
            {
                var end = sql.IndexOf('\n', i);
                end = end < 0 ? sql.Length - 1 : end;
                sb.Append(sql, i, end - i + 1);
                i = end;
            }
            else if (c == '?')
            {
                var j = i + 1;
                while (j < sql.Length && char.IsDigit(sql[j])) j++;
                if (j > i + 1)
                {
                    next = int.Parse(sql.AsSpan(i + 1, j - i - 1), CultureInfo.InvariantCulture) + 1;
                    sb.Append(sql, i, j - i);
                    i = j - 1;
                }
                else sb.Append('?').Append(next++.ToString(CultureInfo.InvariantCulture));
            }
            else sb.Append(c);
        }

        return sb.ToString();
    }

    private static object ParamValue(JsonElement p) => p.ValueKind switch
    {
        JsonValueKind.Null => DBNull.Value,
        JsonValueKind.Number => p.TryGetInt64(out var l) ? l : p.GetDouble(),
        JsonValueKind.String => p.GetString()!,
        JsonValueKind.True => 1L,
        JsonValueKind.False => 0L,
        JsonValueKind.Object => Convert.FromBase64String(p.GetProperty("$b").GetString()!),
        _ => throw new SqliteException("Unsupported parameter", 1),
    };

    private FakeResult Encode(List<(string[] Columns, List<object?[]> Rows, string Meta)> results)
    {
        var json = ToJson(results);
        var totalRows = results.Sum(r => r.Rows.Count);
        var large = Mode == D1TransportMode.Columns || (Mode == D1TransportMode.Automatic && (totalRows > LargeRowCount || json.Length > LargeJsonBytes));
        LastMode = large ? D1TransportMode.Columns : D1TransportMode.Json;
        if (!large) return new FakeResult { Schema = Encoding.UTF8.GetBytes($"json\t{results.Count}"), Body = json };

        var result = new FakeResult();
        var schema = new StringBuilder($"columns\t{results.Count}\n");
        var column = 0;
        foreach (var (columns, rows, meta) in results)
        {
            schema.Append("R\t").Append(rows.Count).Append('\t').Append(columns.Length).Append('\t').Append(meta).Append('\n');
            for (var c = 0; c < columns.Length; c++)
            {
                var cells = rows.Select(r => r[c]).ToList();
                var kind = Kind(cells);
                schema.Append("C\t").Append(columns[c]).Append('\t').Append(kind).Append('\n');
                switch (kind)
                {
                    case "i": result.Ints[column] = cells.Select(v => (int)Convert.ToInt64(v, CultureInfo.InvariantCulture)).ToArray(); break;
                    case "d": result.Doubles[column] = cells.Select(v => Convert.ToDouble(v, CultureInfo.InvariantCulture)).ToArray(); break;
                    case "s": result.Strings[column] = cells.Select(v => (string?)v!).ToArray(); break;
                    case "b": result.Strings[column] = cells.Select(v => v is null ? null! : Convert.ToBase64String((byte[])v)).ToArray(); break;
                    default: result.Strings[column] = cells.Select(v => CellJson(v)).ToArray(); break;
                }

                column++;
            }
        }

        result.Schema = Encoding.UTF8.GetBytes(schema.ToString().TrimEnd('\n'));
        return result;
    }

    private static string Kind(List<object?> cells)
    {
        if (cells.Count == 0) return "s";
        var nonNull = cells.Where(v => v is not null).ToList();
        if (nonNull.Count == 0) return "s";
        if (cells.Any(v => v is null) && nonNull.All(v => v is long or double)) return "m";
        if (nonNull.All(v => v is long l && l >= int.MinValue && l <= int.MaxValue)) return "i";
        if (nonNull.All(v => v is long or double)) return "d";
        if (nonNull.All(v => v is string)) return "s";
        if (nonNull.All(v => v is byte[])) return "b";
        return "m";
    }

    private static string CellJson(object? v)
    {
        var buffer = new ArrayBufferWriter<byte>();
        using (var w = new Utf8JsonWriter(buffer)) WriteCell(w, v);
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    private static void WriteCell(Utf8JsonWriter w, object? v)
    {
        switch (v)
        {
            case null: w.WriteNullValue(); break;
            case long l: w.WriteNumberValue(l); break;
            case double d: w.WriteNumberValue(d); break;
            case string s: w.WriteStringValue(s); break;
            case byte[] b:
                w.WriteStartObject();
                w.WriteBase64String("$b", b);
                w.WriteEndObject();
                break;
            default: w.WriteStringValue(Convert.ToString(v, CultureInfo.InvariantCulture)); break;
        }
    }

    private static byte[] ToJson(List<(string[] Columns, List<object?[]> Rows, string Meta)> results)
    {
        var buffer = new ArrayBufferWriter<byte>();
        // JavaScript's JSON.stringify leaves non-ASCII text as it is; the same escaping makes the byte count (and so the 8 KB threshold) match the host's.
        using (var w = new Utf8JsonWriter(buffer, new JsonWriterOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
        {
            w.WriteStartObject();
            w.WriteStartArray("results");
            foreach (var (columns, rows, meta) in results)
            {
                w.WriteStartObject();
                w.WriteStartArray("columns");
                foreach (var c in columns) w.WriteStringValue(c);
                w.WriteEndArray();
                w.WriteStartArray("rows");
                foreach (var row in rows)
                {
                    w.WriteStartArray();
                    foreach (var cell in row) WriteCell(w, cell);
                    w.WriteEndArray();
                }

                w.WriteEndArray();
                w.WritePropertyName("meta");
                w.WriteRawValue(meta);
                w.WriteEndObject();
            }

            w.WriteEndArray();
            w.WriteEndObject();
        }

        return buffer.WrittenSpan.ToArray();
    }
}
