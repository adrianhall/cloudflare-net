namespace CfApp.Worker.DurableObjects;

/// <summary>A counter Durable Object: one object per name, the count in its SQLite storage. RPC methods are public methods.</summary>
[DurableObject]
public partial class Counter(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Creates the table once per object.</summary>
    protected override ValueTask OnInitAsync()
    {
        State.Storage.Sql.Exec("CREATE TABLE IF NOT EXISTS counts(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
        State.Storage.Sql.Exec("INSERT OR IGNORE INTO counts(id, n) VALUES (1, 0)");
        return ValueTask.CompletedTask;
    }

    /// <summary>Adds to the count and returns the new value.</summary>
    public ValueTask<long> IncrementAsync(long by = 1) =>
        ValueTask.FromResult(State.Storage.Sql.Exec("UPDATE counts SET n = n + ?1 WHERE id = 1 RETURNING n", by).Scalar<long>());

    /// <summary>Reads the count.</summary>
    public long Get() => State.Storage.Sql.Exec("SELECT n FROM counts WHERE id = 1").Scalar<long>();
}
