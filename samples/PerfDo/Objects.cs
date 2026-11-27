namespace PerfDoApp;

/// <summary>Variant min: one synchronous RPC returning a constant. No <c>OnInitAsync</c>, no storage, no services.</summary>
[DurableObject]
public partial class MinDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Returns a constant.</summary>
    public int Ping() => 1;
}

/// <summary>Variant min-sql-query: one query (<c>SELECT 1</c>) in the RPC.</summary>
[DurableObject]
public partial class MinSqlQueryDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Runs the query.</summary>
    public long Ping() => State.Storage.Sql.Exec("SELECT 1").Scalar<long>();
}

/// <summary>Variant min-sql-init: the table is created in <c>OnInitAsync</c>, the RPC is a constant.</summary>
[DurableObject]
public partial class MinSqlInitDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Creates the table.</summary>
    protected override ValueTask OnInitAsync()
    {
        State.Storage.Sql.Exec("CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
        State.Storage.Sql.Exec("INSERT OR IGNORE INTO t(id, n) VALUES (1, 0)");
        return ValueTask.CompletedTask;
    }

    /// <summary>Returns a constant.</summary>
    public int Ping() => 1;
}

/// <summary>Variant min-json: each method touches one part of System.Text.Json (Utf8JsonWriter, Utf8JsonReader, JsonDocument) and nothing else.</summary>
[DurableObject]
public partial class MinJsonDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Writes a small JSON object with a Utf8JsonWriter.</summary>
    public int Writer()
    {
        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using (var w = new System.Text.Json.Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            w.WriteString("sql", "SELECT 1");
            w.WriteNumber("n", 1);
            w.WriteEndObject();
        }

        return buffer.WrittenCount;
    }

    /// <summary>Reads a small JSON object with a Utf8JsonReader.</summary>
    public int Reader()
    {
        var reader = new System.Text.Json.Utf8JsonReader("{\"sql\":\"SELECT 1\",\"n\":1}"u8);
        var n = 0;
        while (reader.Read()) n++;
        return n;
    }

    /// <summary>Parses a small JSON array with a JsonDocument.</summary>
    public int Doc()
    {
        using var document = System.Text.Json.JsonDocument.Parse("[1]");
        return document.RootElement.GetArrayLength();
    }
}

/// <summary>Variant min-arg: a synchronous RPC with one argument.</summary>
[DurableObject]
public partial class MinArgDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Returns its argument.</summary>
    public int Ping(int x) => x;
}

/// <summary>Variant min-async: one asynchronous RPC returning a constant.</summary>
[DurableObject]
public partial class MinAsyncDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Returns a constant.</summary>
    public ValueTask<int> PingAsync() => ValueTask.FromResult(1);
}

/// <summary>Variant min-init: a synchronous RPC and an <c>OnInitAsync</c> that does nothing.</summary>
[DurableObject]
public partial class MinInitDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Does nothing.</summary>
    protected override ValueTask OnInitAsync() => ValueTask.CompletedTask;

    /// <summary>Returns a constant.</summary>
    public int Ping() => 1;
}

/// <summary>Variant min-sql: a table created in <c>OnInitAsync</c> and a query in the RPC.</summary>
[DurableObject]
public partial class MinSqlDo(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Creates the table.</summary>
    protected override ValueTask OnInitAsync()
    {
        State.Storage.Sql.Exec("CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
        State.Storage.Sql.Exec("INSERT OR IGNORE INTO t(id, n) VALUES (1, 0)");
        return ValueTask.CompletedTask;
    }

    /// <summary>Reads the row.</summary>
    public long Ping() => State.Storage.Sql.Exec("SELECT n FROM t WHERE id = 1").Scalar<long>();
}
