namespace Orders;

/// <summary>
/// One object per customer: the customer's order sequence number (1, 2, 3, ...), kept in the object's SQLite storage. <c>POST /orders</c> asks for the next number; the same
/// customer always reaches the same object, so the numbers never repeat.
/// </summary>
[DurableObject]
public partial class OrderCounter(DurableObjectState state) : DurableObject(state)
{
    /// <summary>Creates the table once per object.</summary>
    protected override ValueTask OnInitAsync()
    {
        State.Storage.Sql.Exec("CREATE TABLE IF NOT EXISTS seq(id INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
        State.Storage.Sql.Exec("INSERT OR IGNORE INTO seq(id, n) VALUES (1, 0)");
        return ValueTask.CompletedTask;
    }

    /// <summary>Takes the next sequence number.</summary>
    public ValueTask<long> NextAsync() =>
        ValueTask.FromResult(State.Storage.Sql.Exec("UPDATE seq SET n = n + 1 WHERE id = 1 RETURNING n").Scalar<long>());

    /// <summary>The last number given out (0 for a customer without orders).</summary>
    public long Current() => State.Storage.Sql.Exec("SELECT n FROM seq WHERE id = 1").Scalar<long>();
}
