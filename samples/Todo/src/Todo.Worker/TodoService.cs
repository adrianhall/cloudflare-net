using System.Text;

namespace Todo.Worker;

/// <summary>
/// The todo operations on D1, scoped to one invocation. Every operation writes exactly one structured log entry, on success and on failure:
/// <c>{Operation} todo {TodoId}: {Outcome} in {DurationMs} ms</c> (the list has no id). A D1 failure logs <c>error</c> with the exception type, then rethrows. Titles, notes and bodies are never logged.
/// </summary>
public sealed class TodoService(Env env, TimeProvider time, ILogger<TodoService> logger)
{
    /// <summary>The page size when the client does not ask for one.</summary>
    public const int DefaultLimit = 20;

    /// <summary>The largest page.</summary>
    public const int MaxLimit = 100;

    private const string Columns = "id, title, notes, completed, due_date, created_at, updated_at";

    /// <summary>Lists todos, newest first. Fetches one extra row to know whether another page follows.</summary>
    /// <param name="completed">Only done (true) or only open (false) todos; null for both.</param>
    /// <param name="limit">The page size, 1 to <see cref="MaxLimit"/>.</param>
    /// <param name="after">Only todos with an id below this one (the previous page's cursor).</param>
    /// <param name="ct">Cancellation.</param>
    public Task<TodoPage> ListAsync(bool? completed, int limit, long? after, CancellationToken ct) => Measure(
        "list",
        null,
        async () =>
        {
            var sql = new StringBuilder($"SELECT {Columns} FROM todos");
            var args = new List<D1Value>();
            var clauses = new List<string>();
            if (completed is { } done)
            {
                args.Add(done);
                clauses.Add($"completed = ?{args.Count}");
            }

            if (after is { } cursor)
            {
                args.Add(cursor);
                clauses.Add($"id < ?{args.Count}");
            }

            if (clauses.Count > 0) sql.Append(" WHERE ").Append(string.Join(" AND ", clauses));
            args.Add(limit + 1);
            sql.Append($" ORDER BY id DESC LIMIT ?{args.Count}");

            // Bind takes D1Value values; there is no implicit conversion for nullable primitives, so the list is built clause by clause.
            var result = await env.Db.Prepare(sql.ToString()).Bind(args.ToArray()).AllAsync<TodoItem>(ct);
            var rows = result.Results;
            var hasMore = rows.Count > limit;
            var items = hasMore ? rows.Take(limit).ToList() : rows.ToList();
            return new TodoPage(items, hasMore ? items[^1].Id.ToString() : null);
        },
        (page, ms) => logger.LogInformation("{Operation}: {Outcome} ({ItemCount} items) in {DurationMs} ms", "list", page.Items.Count == 0 ? "empty" : page.NextCursor is null ? "last_page" : "page", page.Items.Count, ms));

    /// <summary>Gets one todo or null.</summary>
    public Task<TodoItem?> GetAsync(long id, CancellationToken ct) => Measure(
        "get",
        id,
        async () => await env.Db.Prepare($"SELECT {Columns} FROM todos WHERE id = ?1").Bind(id).FirstAsync<TodoItem>(ct),
        (todo, ms) => Done("get", id, todo is null ? "not_found" : "found", ms));

    /// <summary>Creates a todo (the input must have passed <see cref="TodoValidator"/>).</summary>
    public async Task<TodoItem> CreateAsync(TodoInput input, CancellationToken ct)
    {
        var now = time.GetUtcNow();
        var created = await Measure(
            "create",
            null,
            async () => await env.Db.Prepare(
                    $"INSERT INTO todos (title, notes, completed, due_date, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5) RETURNING {Columns}")
                .Bind(input.Title!.Trim(), input.Notes, input.Completed ?? false, input.DueDate, now)
                .FirstAsync<TodoItem>(ct),
            (todo, ms) => Done("create", todo!.Id, "created", ms));
        return created!;
    }

    /// <summary>Replaces a todo's fields. Returns null when the id does not exist.</summary>
    public Task<TodoItem?> UpdateAsync(long id, TodoInput input, CancellationToken ct) => Measure(
        "update",
        id,
        async () => await env.Db.Prepare(
                $"UPDATE todos SET title = ?2, notes = ?3, completed = ?4, due_date = ?5, updated_at = ?6 WHERE id = ?1 RETURNING {Columns}")
            .Bind(id, input.Title!.Trim(), input.Notes, input.Completed ?? false, input.DueDate, time.GetUtcNow())
            .FirstAsync<TodoItem>(ct),
        (todo, ms) => Done("update", id, todo is null ? "not_found" : "updated", ms));

    /// <summary>Marks a todo complete (idempotent). Returns null when the id does not exist.</summary>
    public Task<TodoItem?> CompleteAsync(long id, CancellationToken ct) => Measure(
        "complete",
        id,
        async () => await env.Db.Prepare($"UPDATE todos SET completed = 1, updated_at = ?2 WHERE id = ?1 RETURNING {Columns}")
            .Bind(id, time.GetUtcNow())
            .FirstAsync<TodoItem>(ct),
        (todo, ms) => Done("complete", id, todo is null ? "not_found" : "completed", ms));

    /// <summary>Deletes a todo. Returns false when the id does not exist.</summary>
    public Task<bool> DeleteAsync(long id, CancellationToken ct) => Measure(
        "delete",
        id,
        async () => (await env.Db.Prepare("DELETE FROM todos WHERE id = ?1").Bind(id).RunAsync(ct)).Changes > 0,
        (deleted, ms) => Done("delete", id, deleted ? "deleted" : "not_found", ms));

    /// <summary>
    /// Runs one operation and writes exactly one log entry: the success entry from <paramref name="logSuccess"/>, or an <c>error</c> entry when D1 (or anything else) throws,
    /// after which the exception is rethrown. Cancellation is not an error and logs nothing.
    /// </summary>
    private async Task<T> Measure<T>(string operation, long? id, Func<Task<T>> body, Action<T, double> logSuccess)
    {
        var started = time.GetTimestamp();
        try
        {
            var result = await body();
            logSuccess(result, Elapsed(started));
            return result;
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            // D1Exception messages never contain bound values, so the exception type and message are safe to log.
            logger.LogError(e, "{Operation} todo {TodoId}: {Outcome} in {DurationMs} ms ({ExceptionType})", operation, id is null ? "-" : (object)id.Value, "error", Elapsed(started), e.GetType().Name);
            throw;
        }
    }

    private void Done(string operation, long id, string outcome, double ms) =>
        logger.LogInformation("{Operation} todo {TodoId}: {Outcome} in {DurationMs} ms", operation, id, outcome, ms);

    // workerd's clock only advances when I/O happens and is coarse (about a millisecond), so one decimal is all the precision there is.
    private double Elapsed(long started) => Math.Round(time.GetElapsedTime(started).TotalMilliseconds, 1);
}
