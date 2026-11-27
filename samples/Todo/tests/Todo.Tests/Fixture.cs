using Cloudflare.Workers.Testing;
using Xunit;
using Todo.Worker;

namespace Todo.Tests;

/// <summary>The Worker on the test kit's fakes: the generated router, DI, JSON and D1 mappers run on CoreCLR, D1 is in-memory SQLite with the real migrations.</summary>
internal sealed class TodoApi : IDisposable
{
    private readonly D1Fake _db = new();

    internal TodoApi(DateTimeOffset? now = null)
    {
        _db.ApplyMigrations(Path.Combine(AppContext.BaseDirectory, "Migrations"));
        Clock = new TestClock(now ?? new DateTimeOffset(2026, 11, 27, 9, 0, 0, TimeSpan.Zero));
        Host = TestHost.Create<Env>(TestEnv.Create().WithD1("DB", _db), Clock);
    }

    internal TestHost Host { get; }

    internal TestClock Clock { get; }

    internal D1Fake Db => _db;

    internal Task<TestResponse> Send(string method, string path, string? json = null) =>
        Host.InvokeAsync(new TestRequest(method, path, json ?? string.Empty, json is null ? new Dictionary<string, string>() : new Dictionary<string, string> { ["content-type"] = "application/json" }));

    internal Task<TestResponse> Get(string path) => Send("GET", path);

    internal Task<TestResponse> Post(string json) => Send("POST", "/todos", json);

    /// <summary>Creates a todo and returns its id.</summary>
    internal async Task<long> Create(string title, string? notes = null, string? dueDate = null)
    {
        // Hand-built JSON (a leftover of the time the Worker analyzers also ran in test projects; JsonSerializer would work here now). Test values contain no quotes.
        var notesPart = notes is null ? "null" : $"\"{notes}\"";
        var duePart = dueDate is null ? "null" : $"\"{dueDate}\"";
        var response = await Post($$"""{"title":"{{title}}","notes":{{notesPart}},"dueDate":{{duePart}}}""");
        Assert.Equal(201, response.Status);
        return System.Text.Json.JsonDocument.Parse(response.Text).RootElement.GetProperty("id").GetInt64();
    }

    public void Dispose()
    {
        Host.Dispose();
        _db.Dispose();
    }
}

/// <summary>A clock the test moves by hand (createdAt and updatedAt come from it).</summary>
internal sealed class TestClock(DateTimeOffset now) : TimeProvider
{
    private DateTimeOffset _now = now;

    internal void Advance(TimeSpan by) => _now += by;

    public override DateTimeOffset GetUtcNow() => _now;
}
