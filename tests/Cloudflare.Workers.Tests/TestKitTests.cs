using Cloudflare.Workers.Http;
using Cloudflare.Workers.Testing;
using Xunit;

namespace Cloudflare.Workers.Tests;

[Collection("host-bridge")]
[Trait("Suite", "UT-TEST-KIT")]
public class TestKitTests
{
    private static string TempDir() => Directory.CreateTempSubdirectory("cfw-migrations-").FullName;

    [Fact]
    public void Migrations_apply_in_file_name_order_once_and_are_recorded_like_d1()
    {
        var dir = TempDir();
        try
        {
            File.WriteAllText(Path.Combine(dir, "0010_late.sql"), "INSERT INTO log(step) VALUES ('0010');");
            File.WriteAllText(Path.Combine(dir, "0002_second.sql"), "INSERT INTO log(step) VALUES ('0002');");
            File.WriteAllText(Path.Combine(dir, "0001_first.sql"), "CREATE TABLE log(step TEXT);");
            File.WriteAllText(Path.Combine(dir, "readme.txt"), "ignored");
            using var db = new D1Fake();
            Assert.Equal(["0001_first.sql", "0002_second.sql", "0010_late.sql"], db.ApplyMigrations(dir));
            Assert.Empty(db.ApplyMigrations(dir)); // idempotent
            Assert.Equal(3L, db.Execute("SELECT COUNT(*) FROM d1_migrations"));
            Assert.Equal("0002", db.Execute("SELECT step FROM log ORDER BY rowid LIMIT 1 OFFSET 0"));
            File.WriteAllText(Path.Combine(dir, "0011_new.sql"), "INSERT INTO log(step) VALUES ('0011');");
            Assert.Equal(["0011_new.sql"], db.ApplyMigrations(dir));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public void A_failing_migration_is_rolled_back_and_not_recorded()
    {
        var dir = TempDir();
        try
        {
            File.WriteAllText(Path.Combine(dir, "0001_bad.sql"), "CREATE TABLE ok(x); INSERT INTO nowhere VALUES (1);");
            using var db = new D1Fake();
            Assert.ThrowsAny<Exception>(() => db.ApplyMigrations(dir));
            Assert.Equal(0L, db.Execute("SELECT COUNT(*) FROM d1_migrations"));
            Assert.Equal(0L, db.Execute("SELECT COUNT(*) FROM sqlite_master WHERE name = 'ok'"));
        }
        finally
        {
            Directory.Delete(dir, recursive: true);
        }
    }

    [Fact]
    public async Task FakeFetch_routes_by_prefix_the_latest_wins_and_requests_are_recorded()
    {
        var fetch = new FakeFetch()
            .Respond("https://a.test/", FakeFetchResponse.Ok("first"))
            .Respond("https://a.test/special", new FakeFetchResponse(418, "teapot", new Dictionary<string, string> { ["x-h"] = "1" }))
            .Route("https://b.test/", r => FakeFetchResponse.Ok(r.Method + " " + System.Text.Encoding.UTF8.GetString(r.Body)));
        using var host = TestHost.Create();
        host.Bridge.Fetch.Respond("https://a.test/", FakeFetchResponse.Ok("via host"));
        var response = await Cloudflare.Workers.Http.Fetch.Default.FetchAsync("https://a.test/x");
        Assert.Equal("via host", await response.ReadAsStringAsync());
        host.Bridge.Fetch.Respond("https://a.test/special", new FakeFetchResponse(418, "teapot", new Dictionary<string, string> { ["x-h"] = "1" }));
        var special = await Cloudflare.Workers.Http.Fetch.Default.FetchAsync("https://a.test/special");
        Assert.Equal(418, special.Status);
        Assert.Equal("1", special.Headers["x-h"]);
        var posted = await Cloudflare.Workers.Http.Fetch.Default.FetchAsync("https://a.test/post", new FetchOptions { Method = "POST", Body = "body"u8.ToArray() });
        Assert.Equal(["https://a.test/x", "https://a.test/special", "https://a.test/post"], host.Fetch.Requests.Select(r => r.Url));
        Assert.Equal("POST", host.Fetch.Requests[2].Method);
        Assert.Equal("via host", await posted.ReadAsStringAsync());
        await Assert.ThrowsAsync<HttpRequestException>(async () => await Cloudflare.Workers.Http.Fetch.Default.FetchAsync("https://nowhere.test/"));
        _ = fetch;
    }

    [Fact]
    public async Task TestHost_runs_the_generated_dispatcher_and_Dispose_restores_the_previous_bridge()
    {
        var before = HostBridge.Current;
        var host = TestHost.Create();
        Assert.NotSame(before, HostBridge.Current);
        var r = await host.InvokeAsync(TestRequest.Get("/hello/Ada"));
        Assert.Equal(200, r.Status);
        Assert.Equal("hello Ada", r.Text);
        Assert.Equal("text/plain; charset=utf-8", r.Headers["content-type"]);
        Assert.Equal(404, (await host.InvokeAsync(TestRequest.Get("/nothing"))).Status);
        Assert.Equal(405, (await host.InvokeAsync(new TestRequest("DELETE", "/hello/Ada"))).Status);
        host.Dispose();
        Assert.Same(before, HostBridge.Current);
        await Assert.ThrowsAsync<ObjectDisposedException>(async () => await host.InvokeAsync(TestRequest.Get("/hello/Ada")));
        host.Dispose(); // idempotent
    }

    [Fact]
    public async Task Create_of_a_marker_type_runs_the_assemblys_module_initializers_and_the_time_provider_is_restored()
    {
        var original = ServiceDefaults.TimeProvider;
        using (var host = TestHost.Create<TestWorker.Env>(time: new TestClock()))
        {
            Assert.IsType<TestClock>(ServiceDefaults.TimeProvider);
            Assert.Equal(200, (await host.InvokeAsync(TestRequest.Get("/hello/x"))).Status);
        }

        Assert.Same(original, ServiceDefaults.TimeProvider);
    }

    [Fact]
    public async Task Logs_are_captured_per_host()
    {
        using var app = TestApp.Create();
        await app.Get("/whoami");
        Assert.NotEmpty(app.Host.Logs);
        using var second = TestHost.Create();
        Assert.Empty(second.Logs);
    }

    private sealed class TestClock : TimeProvider;
}

[Collection("host-bridge")]
[Trait("Suite", "UT-HTTP-JSON")]
public class JsonHttpTests
{
    [Fact]
    public async Task Json_requests_and_responses_use_the_source_generated_context()
    {
        using var app = TestApp.Create();
        var created = await app.PostJson("/orders", """{"customer":"Ada","amountCents":1250,"note":"hi"}""");
        Assert.True(created.Status == 201, string.Join("\n", app.Host.Logs.Select(l => l.Json)));
        Assert.Equal("application/json", created.Headers["content-type"]);
        Assert.Equal("/orders/1", created.Headers["location"]);
        Assert.Equal("""{"status":"created","orders":1}""", created.Text);
        var one = await app.Get("/orders/1");
        Assert.Equal(200, one.Status);
        var json = System.Text.Json.JsonDocument.Parse(one.Text).RootElement;
        Assert.Equal("Ada", json.GetProperty("customer").GetString());
        Assert.Equal(1250, json.GetProperty("amountCents").GetInt64());
        Assert.Equal(404, (await app.Get("/orders/99")).Status);
        var list = await app.Get("/orders");
        Assert.Equal(1, System.Text.Json.JsonDocument.Parse(list.Text).RootElement.GetArrayLength());
        Assert.Equal("1", (await app.Get("/count")).Text);
    }

    [Fact]
    public async Task Invalid_json_is_a_400_problem_and_does_not_log_an_error_with_the_body()
    {
        using var app = TestApp.Create();
        var bad = await app.PostJson("/orders", "{not json");
        Assert.Equal(400, bad.Status);
        Assert.Equal("application/problem+json", bad.Headers["content-type"]);
        Assert.Contains("Bad Request", bad.Text);
        Assert.DoesNotContain("not json", bad.Text);
    }

    [Fact]
    public async Task A_json_null_body_reaches_the_handler_as_null()
    {
        using var app = TestApp.Create();
        Assert.Equal(400, (await app.PostJson("/orders", "null")).Status);
    }

    [Fact]
    public async Task An_unhandled_exception_is_a_500_that_is_logged()
    {
        using var app = TestApp.Create();
        var r = await app.Get("/explode");
        Assert.Equal(500, r.Status);
        Assert.Contains(app.Host.Logs, l => l.Level == Cloudflare.Workers.Logging.LogLevel.Error);
    }
}
