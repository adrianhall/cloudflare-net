using System.Text.Json;
using Cloudflare.Workers.Testing;
using Xunit;

namespace Todo.Tests;

// The test kit installs one fake host at a time, so these tests must not run in parallel.
[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

/// <summary>Unit tests of the Todo API on the test kit: the generated router, DI, JSON and D1 mappers run on CoreCLR; D1 is the kit's in-memory fake with the real migration.</summary>
[Collection("host-bridge")]
public class TodoApiTests
{
    private static JsonElement Parse(TestResponse response) => JsonDocument.Parse(response.Text).RootElement;

    [Fact]
    public async Task Create_returns_201_with_location_and_the_stored_todo()
    {
        using var api = new TodoApi();
        var response = await api.Post("""{"title":"  Buy milk ","notes":"2 litres","dueDate":"2026-12-01"}""");
        Assert.Equal(201, response.Status);
        Assert.Equal("/todos/1", response.Headers["location"]);
        var todo = Parse(response);
        Assert.Equal(1, todo.GetProperty("id").GetInt64());
        Assert.Equal("Buy milk", todo.GetProperty("title").GetString());
        Assert.Equal("2 litres", todo.GetProperty("notes").GetString());
        Assert.False(todo.GetProperty("completed").GetBoolean());
        Assert.Equal("2026-12-01", todo.GetProperty("dueDate").GetString());
        Assert.Equal(new DateTimeOffset(2026, 11, 27, 9, 0, 0, TimeSpan.Zero), todo.GetProperty("createdAt").GetDateTimeOffset());
        Assert.Equal(todo.GetProperty("createdAt").GetDateTimeOffset(), todo.GetProperty("updatedAt").GetDateTimeOffset());
    }

    [Fact]
    public async Task Get_returns_the_todo_and_404_problem_json_when_missing()
    {
        using var api = new TodoApi();
        var id = await api.Create("Write docs");
        var found = await api.Get($"/todos/{id}");
        Assert.Equal(200, found.Status);
        Assert.Equal("Write docs", Parse(found).GetProperty("title").GetString());

        var missing = await api.Get("/todos/999");
        Assert.Equal(404, missing.Status);
        Assert.StartsWith("application/problem+json", missing.Headers["content-type"]);
        var problem = Parse(missing);
        Assert.Equal(404, problem.GetProperty("status").GetInt32());
        Assert.Equal("Todo not found", problem.GetProperty("title").GetString());
    }

    [Fact]
    public async Task A_non_numeric_id_does_not_match_the_route()
    {
        using var api = new TodoApi();
        Assert.Equal(404, (await api.Get("/todos/abc")).Status);
    }

    [Theory]
    [InlineData("""{}""", "title")]
    [InlineData("""{"title":""}""", "title")]
    [InlineData("""{"title":"   "}""", "title")]
    [InlineData("""{"dueDate":"2026-13-45","title":"x"}""", "dueDate")]
    [InlineData("""{"dueDate":"12/01/2026","title":"x"}""", "dueDate")]
    public async Task Create_rejects_invalid_fields_with_400_problem_json(string body, string field)
    {
        using var api = new TodoApi();
        var response = await api.Post(body);
        Assert.Equal(400, response.Status);
        Assert.StartsWith("application/problem+json", response.Headers["content-type"]);
        var errors = Parse(response).GetProperty("errors");
        Assert.True(errors.TryGetProperty(field, out var messages), response.Text);
        Assert.NotEmpty(messages.EnumerateArray());
        Assert.Equal(0L, api.Db.Execute("SELECT COUNT(*) FROM todos"));
    }

    [Fact]
    public async Task A_title_of_200_characters_is_valid_and_201_is_not()
    {
        using var api = new TodoApi();
        Assert.Equal(201, (await api.Post($$"""{"title":"{{new string('a', 200)}}"}""")).Status);
        var tooLong = await api.Post($$"""{"title":"{{new string('a', 201)}}"}""");
        Assert.Equal(400, tooLong.Status);
        Assert.Contains("at most 200", tooLong.Text);
    }

    [Fact]
    public async Task All_invalid_fields_are_reported_together()
    {
        using var api = new TodoApi();
        var errors = Parse(await api.Post("""{"title":"","dueDate":"soon"}""")).GetProperty("errors");
        Assert.True(errors.TryGetProperty("title", out _));
        Assert.True(errors.TryGetProperty("dueDate", out _));
    }

    [Theory]
    [InlineData("not json")]
    [InlineData("")]
    public async Task A_malformed_or_missing_body_is_400_not_500(string body)
    {
        using var api = new TodoApi();
        var response = await api.Post(body);
        Assert.Equal(400, response.Status);
        Assert.True(Parse(response).GetProperty("errors").TryGetProperty("body", out _));
    }

    [Fact]
    public async Task Put_replaces_the_fields_and_moves_updatedAt()
    {
        using var api = new TodoApi();
        var id = await api.Create("Old", "n", "2026-12-01");
        api.Clock.Advance(TimeSpan.FromMinutes(5));
        var response = await api.Send("PUT", $"/todos/{id}", """{"title":"New","completed":true}""");
        Assert.Equal(200, response.Status);
        var todo = Parse(response);
        Assert.Equal("New", todo.GetProperty("title").GetString());
        Assert.True(todo.GetProperty("completed").GetBoolean());
        Assert.False(todo.TryGetProperty("notes", out _)); // PUT replaces: omitted optional fields are cleared, and nulls are left out of the JSON
        Assert.False(todo.TryGetProperty("dueDate", out _));
        Assert.Equal(TimeSpan.FromMinutes(5), todo.GetProperty("updatedAt").GetDateTimeOffset() - todo.GetProperty("createdAt").GetDateTimeOffset());
    }

    [Fact]
    public async Task Put_validates_and_404s()
    {
        using var api = new TodoApi();
        var id = await api.Create("Keep");
        Assert.Equal(400, (await api.Send("PUT", $"/todos/{id}", """{"title":""}""")).Status);
        Assert.Equal("Keep", api.Db.Execute($"SELECT title FROM todos WHERE id = {id}"));
        var missing = await api.Send("PUT", "/todos/42", """{"title":"x"}""");
        Assert.Equal(404, missing.Status);
        Assert.StartsWith("application/problem+json", missing.Headers["content-type"]);
    }

    [Fact]
    public async Task Complete_marks_done_is_idempotent_and_404s()
    {
        using var api = new TodoApi();
        var id = await api.Create("Ship it");
        api.Clock.Advance(TimeSpan.FromSeconds(30));
        for (var i = 0; i < 2; i++)
        {
            var response = await api.Send("PATCH", $"/todos/{id}/complete");
            Assert.Equal(200, response.Status);
            Assert.True(Parse(response).GetProperty("completed").GetBoolean());
        }

        Assert.Equal(404, (await api.Send("PATCH", "/todos/77/complete")).Status);
    }

    [Fact]
    public async Task Delete_returns_204_then_404()
    {
        using var api = new TodoApi();
        var id = await api.Create("Temporary");
        var deleted = await api.Send("DELETE", $"/todos/{id}");
        Assert.Equal(204, deleted.Status);
        Assert.Empty(deleted.Body);
        Assert.Equal(404, (await api.Get($"/todos/{id}")).Status);
        Assert.Equal(404, (await api.Send("DELETE", $"/todos/{id}")).Status);
    }

    [Fact]
    public async Task List_pages_newest_first_with_a_cursor()
    {
        using var api = new TodoApi();
        for (var i = 1; i <= 5; i++) await api.Create($"todo {i}");

        var first = Parse(await api.Get("/todos?limit=2"));
        Assert.Equal(["todo 5", "todo 4"], Titles(first));
        var cursor = first.GetProperty("nextCursor").GetString();
        Assert.Equal("4", cursor);

        var second = Parse(await api.Get($"/todos?limit=2&cursor={cursor}"));
        Assert.Equal(["todo 3", "todo 2"], Titles(second));

        var last = Parse(await api.Get($"/todos?limit=2&cursor={second.GetProperty("nextCursor").GetString()}"));
        Assert.Equal(["todo 1"], Titles(last));
        Assert.False(last.TryGetProperty("nextCursor", out _)); // no further page: null is omitted
    }

    [Fact]
    public async Task List_filters_by_completed_and_the_default_page_size_is_20()
    {
        using var api = new TodoApi();
        for (var i = 1; i <= 25; i++) await api.Create($"todo {i}");
        await api.Send("PATCH", "/todos/3/complete");
        await api.Send("PATCH", "/todos/9/complete");

        Assert.Equal(["todo 9", "todo 3"], Titles(Parse(await api.Get("/todos?completed=true"))));
        var open = Parse(await api.Get("/todos?completed=false"));
        Assert.Equal(20, Titles(open).Count);
        Assert.NotNull(open.GetProperty("nextCursor").GetString());
        // The filter and the cursor combine.
        var rest = Parse(await api.Get($"/todos?completed=false&cursor={open.GetProperty("nextCursor").GetString()}"));
        Assert.Equal(["todo 4", "todo 2", "todo 1"], Titles(rest));
    }

    [Fact]
    public async Task List_of_an_empty_database_is_an_empty_page()
    {
        using var api = new TodoApi();
        var response = await api.Get("/todos");
        Assert.Equal(200, response.Status);
        Assert.Equal("""{"items":[]}""", response.Text);
    }

    [Theory]
    [InlineData("limit=0", "limit")]
    [InlineData("limit=101", "limit")]
    [InlineData("limit=abc", "limit")]
    [InlineData("completed=maybe", "completed")]
    [InlineData("cursor=-1", "cursor")]
    [InlineData("cursor=abc", "cursor")]
    public async Task List_rejects_bad_query_parameters(string query, string field)
    {
        using var api = new TodoApi();
        var response = await api.Get("/todos?" + query);
        Assert.Equal(400, response.Status);
        Assert.True(Parse(response).GetProperty("errors").TryGetProperty(field, out _));
    }

    [Fact]
    public async Task Every_operation_writes_exactly_one_structured_entry_without_user_content()
    {
        using var api = new TodoApi();
        var id = await api.Create("TOP-SECRET-TITLE", "TOP-SECRET-NOTES");
        Assert.Single(api.Host.Logs); // the create above

        // (request, the entry it must write)
        (string Method, string Path, string? Body, string Message)[] steps =
        [
            ("GET", $"/todos/{id}", null, "get todo 1: found"),
            ("GET", "/todos", null, "list: last_page (1 items)"),
            ("PUT", $"/todos/{id}", """{"title":"TOP-SECRET-TITLE-2"}""", "update todo 1: updated"),
            ("PATCH", $"/todos/{id}/complete", null, "complete todo 1: completed"),
            ("POST", "/todos", """{"title":""}""", "create rejected"),
            ("DELETE", $"/todos/{id}", null, "delete todo 1: deleted"),
            ("DELETE", $"/todos/{id}", null, "delete todo 1: not_found"),
            ("GET", $"/todos/{id}", null, "get todo 1: not_found"),
        ];
        foreach (var (method, path, body, message) in steps)
        {
            var before = api.Host.Logs.Count;
            await api.Send(method, path, body);
            var written = api.Host.Logs.Skip(before).ToList();
            var entry = Assert.Single(written);
            Assert.StartsWith(message, entry.Message);
        }

        // Named holes survive as structured properties: the entry is one JSON object, so Workers Logs can filter on them.
        var created = api.Host.Logs.First();
        Assert.Contains("\"Operation\":\"create\"", created.Json);
        Assert.Contains("\"TodoId\":1,", created.Json);
        Assert.Contains("\"Outcome\":\"created\"", created.Json);
        Assert.Contains("\"DurationMs\":", created.Json);
        Assert.Contains("\"handler\":\"CreateTodo\"", created.Json);
        Assert.DoesNotContain(api.Host.Logs, l => l.Json.Contains("TOP-SECRET"));
    }

    [Theory]
    [InlineData("POST", "/todos", """{"title":"TOP-SECRET-TITLE"}""", "create")]
    [InlineData("GET", "/todos/1", null, "get")]
    [InlineData("GET", "/todos", null, "list")]
    [InlineData("PUT", "/todos/1", """{"title":"TOP-SECRET-TITLE"}""", "update")]
    [InlineData("PATCH", "/todos/1/complete", null, "complete")]
    [InlineData("DELETE", "/todos/1", null, "delete")]
    public async Task A_d1_failure_is_a_500_problem_and_exactly_one_error_entry(string method, string path, string? body, string operation)
    {
        using var api = new TodoApi();
        api.Db.Execute("DROP TABLE todos");
        var response = await api.Send(method, path, body);
        Assert.Equal(500, response.Status);
        Assert.StartsWith("application/problem+json", response.Headers["content-type"]);
        Assert.DoesNotContain("todos", response.Text); // no table name, SQL or exception text reaches the client

        var entry = Assert.Single(api.Host.Logs);
        Assert.Equal(Cloudflare.Workers.Logging.LogLevel.Error, entry.Level);
        Assert.StartsWith($"{operation} todo ", entry.Message);
        Assert.Contains("\"Outcome\":\"error\"", entry.Json);
        Assert.Contains("\"Operation\":\"" + operation + "\"", entry.Json);
        Assert.Contains("\"ExceptionType\":\"D1Exception\"", entry.Json);
        Assert.DoesNotContain("TOP-SECRET", entry.Json);
    }

    private static List<string> Titles(JsonElement page) => page.GetProperty("items").EnumerateArray().Select(i => i.GetProperty("title").GetString()!).ToList();
}
