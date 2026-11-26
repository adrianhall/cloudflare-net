namespace Orders;

/// <summary>Time for the log entries; a singleton over <see cref="TimeProvider"/> so tests can fix it.</summary>
public interface IClock
{
    /// <summary>Gets the current time.</summary>
    DateTimeOffset UtcNow { get; }
}

/// <summary>The clock of a deployed Worker.</summary>
public sealed class SystemClock(TimeProvider time) : IClock
{
    /// <inheritdoc/>
    public DateTimeOffset UtcNow => time.GetUtcNow();
}

/// <summary>The order operations, scoped to one invocation.</summary>
public sealed class OrderService(Env env, ILogger<OrderService> logger, IClock clock)
{
    private const string Columns = "id, customer, amount_cents, note, created_at";

    /// <summary>The largest amount that survives the JavaScript boundary exactly (DEC-27): below 2^53.</summary>
    public const long MaxAmountCents = (1L << 53) - 1;

    /// <summary>Lists the newest orders.</summary>
    public async Task<IReadOnlyList<Order>> ListAsync(CancellationToken ct)
    {
        var result = await env.Db.Prepare($"SELECT {Columns} FROM orders ORDER BY id DESC LIMIT 100").AllAsync<Order>(ct);
        logger.LogInformation("Listed {Count} orders (rows read {RowsRead})", result.Results.Count, result.Meta.RowsRead);
        return result.Results;
    }

    /// <summary>Gets one order or null.</summary>
    public Task<Order?> GetAsync(long id, CancellationToken ct) =>
        env.Db.Prepare($"SELECT {Columns} FROM orders WHERE id = ?1").Bind(id).FirstAsync<Order>(ct).AsTask();

    /// <summary>Counts the orders.</summary>
    public async Task<long> CountAsync(CancellationToken ct) => await env.Db.Prepare("SELECT COUNT(*) FROM orders").FirstValueAsync<long>(ct);

    /// <summary>Creates an order and returns its id.</summary>
    public async Task<long> CreateAsync(NewOrder order, CancellationToken ct)
    {
        var run = await env.Db.Prepare("INSERT INTO orders (customer, amount_cents, note) VALUES (?1, ?2, ?3)").Bind(order.Customer, order.AmountCents, order.Note).RunAsync(ct);
        logger.LogInformation("Created order {OrderId} for {Customer}: {AmountCents} cents at {Now}", run.LastRowId, order.Customer, order.AmountCents, clock.UtcNow.ToString("o"));
        return run.LastRowId;
    }

    /// <summary>Creates many orders in one atomic batch: if one is rejected, none is stored.</summary>
    public async Task<int> CreateManyAsync(IReadOnlyList<NewOrder> orders, CancellationToken ct)
    {
        var statements = orders.Select(o => env.Db.Prepare("INSERT INTO orders (customer, amount_cents, note) VALUES (?1, ?2, ?3)").Bind(o.Customer, o.AmountCents, o.Note));
        var results = await env.Db.BatchAsync(statements, ct);
        logger.LogInformation("Created {Count} orders in one batch", results.Count);
        return results.Count;
    }
}
