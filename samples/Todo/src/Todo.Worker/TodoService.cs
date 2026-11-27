using System.Text;

namespace Todo.Worker;

/// <summary>
/// The todo operations on D1, scoped to one invocation. Every operation writes one structured log entry:
/// <c>{Operation} todo {TodoId}: {Outcome} in {DurationMs} ms</c> (the list has no id). Titles, notes and bodies are never logged.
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
    public async Task<TodoPage> ListAsync(bool? completed, int limit, long? after, CancellationToken ct)
    {
        var started = time.GetTimestamp();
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

        var result = await env.Db.Prepare(sql.ToString()).Bind(args.ToArray()).AllAsync<TodoItem>(ct);
        var rows = result.Results;
        var hasMore = rows.Count > limit;
        var items = hasMore ? rows.Take(limit).ToList() : rows.ToList();
        var next = hasMore ? items[^1].Id.ToString() : null;
        logger.LogInformation("{Operation}: {Outcome} ({ItemCount} items) in {DurationMs} ms", "list", items.Count == 0 ? "empty" : hasMore ? "page" : "last_page", items.Count, Elapsed(started));
        return new TodoPage(items, next);
    }

    /// <summary>Gets one todo or null.</summary>
    public async Task<TodoItem?> GetAsync(long id, CancellationToken ct)
    {
        var started = time.GetTimestamp();
        var todo = await env.Db.Prepare($"SELECT {Columns} FROM todos WHERE id = ?1").Bind(id).FirstAsync<TodoItem>(ct);
        Log("get", id, todo is null ? "not_found" : "found", started);
        return todo;
    }

    /// <summary>Creates a todo (the input must have passed <see cref="TodoValidator"/>).</summary>
    public async Task<TodoItem> CreateAsync(TodoInput input, CancellationToken ct)
    {
        var started = time.GetTimestamp();
        var now = time.GetUtcNow();
        var created = await env.Db.Prepare(
                $"INSERT INTO todos (title, notes, completed, due_date, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5) RETURNING {Columns}")
            .Bind(input.Title!.Trim(), input.Notes, input.Completed ?? false, input.DueDate, now)
            .FirstAsync<TodoItem>(ct);
        Log("create", created!.Id, "created", started);
        return created;
    }

    /// <summary>Replaces a todo's fields. Returns null when the id does not exist.</summary>
    public async Task<TodoItem?> UpdateAsync(long id, TodoInput input, CancellationToken ct)
    {
        var started = time.GetTimestamp();
        var updated = await env.Db.Prepare(
                $"UPDATE todos SET title = ?2, notes = ?3, completed = ?4, due_date = ?5, updated_at = ?6 WHERE id = ?1 RETURNING {Columns}")
            .Bind(id, input.Title!.Trim(), input.Notes, input.Completed ?? false, input.DueDate, time.GetUtcNow())
            .FirstAsync<TodoItem>(ct);
        Log("update", id, updated is null ? "not_found" : "updated", started);
        return updated;
    }

    /// <summary>Marks a todo complete (idempotent). Returns null when the id does not exist.</summary>
    public async Task<TodoItem?> CompleteAsync(long id, CancellationToken ct)
    {
        var started = time.GetTimestamp();
        var done = await env.Db.Prepare($"UPDATE todos SET completed = 1, updated_at = ?2 WHERE id = ?1 RETURNING {Columns}")
            .Bind(id, time.GetUtcNow())
            .FirstAsync<TodoItem>(ct);
        Log("complete", id, done is null ? "not_found" : "completed", started);
        return done;
    }

    /// <summary>Deletes a todo. Returns false when the id does not exist.</summary>
    public async Task<bool> DeleteAsync(long id, CancellationToken ct)
    {
        var started = time.GetTimestamp();
        var run = await env.Db.Prepare("DELETE FROM todos WHERE id = ?1").Bind(id).RunAsync(ct);
        var deleted = run.Changes > 0;
        Log("delete", id, deleted ? "deleted" : "not_found", started);
        return deleted;
    }

    private void Log(string operation, long id, string outcome, long started) =>
        logger.LogInformation("{Operation} todo {TodoId}: {Outcome} in {DurationMs} ms", operation, id, outcome, Elapsed(started));

    // workerd's clock only advances when I/O happens and is coarse (about a millisecond), so one decimal is all the precision there is.
    private double Elapsed(long started) => Math.Round(time.GetElapsedTime(started).TotalMilliseconds, 1);
}
