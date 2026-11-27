using System.Net;

namespace Todo.Worker.Handlers;

/// <summary>The HTTP API of the todo list.</summary>
public class TodoHandlers(TodoService todos, ILogger<TodoHandlers> logger)
{
    /// <summary>GET /todos?completed=&amp;limit=&amp;cursor=: a page of todos, newest first.</summary>
    [CloudflareWorker("ListTodos")]
    public async Task<WorkerResponse> List([HttpRoute("GET", "todos")] WorkerRequest req, WorkerContext context)
    {
        try
        {
            var errors = new Dictionary<string, string[]>();
            bool? completed = null;
            if (req.Query["completed"] is { Length: > 0 } c)
            {
                if (bool.TryParse(c, out var parsed)) completed = parsed;
                else errors["completed"] = ["completed must be true or false."];
            }

            var limit = TodoService.DefaultLimit;
            if (req.Query["limit"] is { Length: > 0 } l && !(int.TryParse(l, out limit) && limit is >= 1 and <= TodoService.MaxLimit))
            {
                errors["limit"] = [$"limit must be between 1 and {TodoService.MaxLimit}."];
            }

            long? after = null;
            if (req.Query["cursor"] is { Length: > 0 } k)
            {
                if (long.TryParse(k, out var id) && id > 0) after = id;
                else errors["cursor"] = ["cursor is not a cursor returned by this API."];
            }

            if (errors.Count > 0) return Invalid(req, "list", errors);
            var res = req.CreateResponse();
            res.WriteAsJson(await todos.ListAsync(completed, limit, after, context.CancellationToken));
            return res;
        }
        catch (D1Exception)
        {
            // TodoService has already logged the failure (outcome error); the client gets a generic 500, never the exception.
            return Problem(req, HttpStatusCode.InternalServerError, "The todo store failed", "Try again later.");
        }
    }

    /// <summary>GET /todos/{id}: one todo, or 404.</summary>
    [CloudflareWorker("GetTodo")]
    public async Task<WorkerResponse> Get([HttpRoute("GET", "todos/{id:long}")] WorkerRequest req, long id, WorkerContext context)
    {
        try
        {
            var todo = await todos.GetAsync(id, context.CancellationToken);
            return todo is null ? NotFound(req, id) : Ok(req, todo);
        }
        catch (D1Exception)
        {
            // TodoService has already logged the failure (outcome error); the client gets a generic 500, never the exception.
            return Problem(req, HttpStatusCode.InternalServerError, "The todo store failed", "Try again later.");
        }
    }

    /// <summary>POST /todos: creates a todo; 201 with a Location header, or 400 with field errors.</summary>
    [CloudflareWorker("CreateTodo")]
    public async Task<WorkerResponse> Create([HttpRoute("POST", "todos")] WorkerRequest req, WorkerContext context)
    {
        try
        {
            var (input, errors) = await ReadAsync(req);
            if (errors.Count > 0) return Invalid(req, "create", errors);
            var created = await todos.CreateAsync(input!, context.CancellationToken);
            var res = req.CreateResponse(HttpStatusCode.Created);
            res.Headers.Set("location", "/todos/" + created.Id);
            res.WriteAsJson(created);
            return res;
        }
        catch (D1Exception)
        {
            // TodoService has already logged the failure (outcome error); the client gets a generic 500, never the exception.
            return Problem(req, HttpStatusCode.InternalServerError, "The todo store failed", "Try again later.");
        }
    }

    /// <summary>PUT /todos/{id}: replaces title, notes, completed and dueDate; 404 when the todo does not exist.</summary>
    [CloudflareWorker("UpdateTodo")]
    public async Task<WorkerResponse> Update([HttpRoute("PUT", "todos/{id:long}")] WorkerRequest req, long id, WorkerContext context)
    {
        try
        {
            var (input, errors) = await ReadAsync(req);
            if (errors.Count > 0) return Invalid(req, "update", errors);
            var updated = await todos.UpdateAsync(id, input!, context.CancellationToken);
            return updated is null ? NotFound(req, id) : Ok(req, updated);
        }
        catch (D1Exception)
        {
            // TodoService has already logged the failure (outcome error); the client gets a generic 500, never the exception.
            return Problem(req, HttpStatusCode.InternalServerError, "The todo store failed", "Try again later.");
        }
    }

    /// <summary>PATCH /todos/{id}/complete: marks the todo complete (repeating it changes nothing but updatedAt).</summary>
    [CloudflareWorker("CompleteTodo")]
    public async Task<WorkerResponse> Complete([HttpRoute("PATCH", "todos/{id:long}/complete")] WorkerRequest req, long id, WorkerContext context)
    {
        try
        {
            var done = await todos.CompleteAsync(id, context.CancellationToken);
            return done is null ? NotFound(req, id) : Ok(req, done);
        }
        catch (D1Exception)
        {
            // TodoService has already logged the failure (outcome error); the client gets a generic 500, never the exception.
            return Problem(req, HttpStatusCode.InternalServerError, "The todo store failed", "Try again later.");
        }
    }

    /// <summary>DELETE /todos/{id}: 204, or 404 when the todo does not exist.</summary>
    [CloudflareWorker("DeleteTodo")]
    public async Task<WorkerResponse> Delete([HttpRoute("DELETE", "todos/{id:long}")] WorkerRequest req, long id, WorkerContext context)
    {
        try
        {
            return await todos.DeleteAsync(id, context.CancellationToken) ? req.CreateResponse(HttpStatusCode.NoContent) : NotFound(req, id);
        }
        catch (D1Exception)
        {
            // TodoService has already logged the failure (outcome error); the client gets a generic 500, never the exception.
            return Problem(req, HttpStatusCode.InternalServerError, "The todo store failed", "Try again later.");
        }
    }

    private static async Task<(TodoInput? Input, Dictionary<string, string[]> Errors)> ReadAsync(WorkerRequest req)
    {
        TodoInput? input;
        try
        {
            input = await req.ReadFromJsonAsync<TodoInput>();
        }
        catch (System.Text.Json.JsonException)
        {
            return (null, new Dictionary<string, string[]> { ["body"] = ["The body is not valid JSON for a todo."] });
        }

        return (input, TodoValidator.Validate(input));
    }

    private static WorkerResponse Ok(WorkerRequest req, TodoItem todo)
    {
        var res = req.CreateResponse();
        res.WriteAsJson(todo);
        return res;
    }

    private WorkerResponse Invalid(WorkerRequest req, string operation, Dictionary<string, string[]> errors)
    {
        logger.LogWarning("{Operation} rejected: {ErrorCount} invalid field(s): {Fields}", operation, errors.Count, string.Join(",", errors.Keys));
        return Problem(req, HttpStatusCode.BadRequest, "One or more fields are invalid.", errors: errors);
    }

    private WorkerResponse NotFound(WorkerRequest req, long id) => Problem(req, HttpStatusCode.NotFound, "Todo not found", $"There is no todo with id {id}.");

    private static WorkerResponse Problem(WorkerRequest req, HttpStatusCode status, string title, string? detail = null, Dictionary<string, string[]>? errors = null)
    {
        var res = req.CreateResponse(status);
        res.WriteAsJson(new Problem(title, (int)status, detail, errors));
        res.Headers.Set("content-type", "application/problem+json");
        return res;
    }
}
