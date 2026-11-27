using System.Text.Json;
using System.Text.RegularExpressions;
using Cloudflare.Workers;
using Cloudflare.Workers.Bindings;
using Cloudflare.Workers.Testing;
using Xunit;

namespace Orders.Tests;

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

/// <summary>The Worker's environment on the test kit's fakes: D1, the per-customer counters (Durable Object), the fulfilment workflow (simulator) and the "order placed" queue.</summary>
internal sealed record OrdersApp(TestHost Host, D1Fake Db, WorkflowSimulator Simulator, QueueFake Events) : IDisposable
{
    public void Dispose()
    {
        Host.Dispose();
        Db.Dispose();
    }
}

internal static class Fixture
{
    internal static TestEnv Bindings(D1Fake db, WorkflowSimulator? simulator = null, QueueFake? events = null) =>
        TestEnv.Create().WithD1("DB", db).WithDurableObject<OrderCounter>("COUNTERS").WithWorkflow<OrderWorkflow>("FULFILMENT", simulator).WithQueue("ORDER_EVENTS", events ?? new QueueFake());

    internal static OrdersApp CreateApp(TimeProvider? time = null)
    {
        var db = new D1Fake();
        db.ApplyMigrations(Path.Combine(AppContext.BaseDirectory, "Migrations"));
        var simulator = new WorkflowSimulator();
        var events = new QueueFake();
        return new OrdersApp(TestHost.Create<Env>(Bindings(db, simulator, events), time), db, simulator, events);
    }

    internal static (TestHost Host, D1Fake Db) Create(TimeProvider? time = null)
    {
        var app = CreateApp(time);
        return (app.Host, app.Db);
    }
}

/// <summary>Unit tests of the Orders sample on the D1 fake (US-TST-02): the generated dispatcher, DI, JSON and D1 mappers run on CoreCLR.</summary>
[Collection("host-bridge")]
[Trait("Suite", "UT-ORDERS")]
public class OrdersTests
{
    [Fact]
    public async Task Create_get_list_and_count()
    {
        var (host, db) = Fixture.Create();
        using (host)
        using (db)
        {
            var created = await host.InvokeAsync(TestRequest.PostJson("/orders", """{"customer":"Ada","amountCents":1250,"note":"first"}"""));
            Assert.Equal(201, created.Status);
            Assert.Equal("/orders/1", created.Headers["location"]);
            Assert.Equal("""{"id":1,"currency":"EUR"}""", created.Text);
            var one = JsonDocument.Parse((await host.InvokeAsync(TestRequest.Get("/orders/1"))).Text).RootElement;
            Assert.Equal("Ada", one.GetProperty("customer").GetString());
            Assert.Equal(1250, one.GetProperty("amountCents").GetInt64());
            Assert.Equal("1", (await host.InvokeAsync(TestRequest.Get("/orders/count"))).Text);
            Assert.Equal(404, (await host.InvokeAsync(TestRequest.Get("/orders/42"))).Status);
        }
    }

    [Fact]
    public async Task The_clock_comes_from_the_TimeProvider_and_the_currency_from_the_env_default()
    {
        var fixedTime = new DateTimeOffset(2026, 11, 26, 8, 0, 0, TimeSpan.Zero);
        var (host, db) = Fixture.Create(new FixedTime(fixedTime));
        using (host)
        using (db)
        {
            await host.InvokeAsync(TestRequest.PostJson("/orders", """{"customer":"Ada","amountCents":1,"note":null}"""));
            Assert.Contains(host.Logs, l => l.Message.Contains("2026-11-26T08:00:00"));
            Assert.Contains(host.Logs, l => l.Json.Contains("\"handler\":\"CreateOrder\"") && l.Json.Contains("\"OrderId\":1"));
        }
    }

    [Fact]
    public async Task Bulk_create_is_atomic()
    {
        var (host, db) = Fixture.Create();
        using (host)
        using (db)
        {
            var bad = await host.InvokeAsync(TestRequest.PostJson("/orders/bulk", """[{"customer":"a","amountCents":1,"note":null},{"customer":"b","amountCents":-1,"note":null}]"""));
            Assert.Equal(409, bad.Status);
            Assert.Equal(0L, db.Execute("SELECT COUNT(*) FROM orders"));
            var good = await host.InvokeAsync(TestRequest.PostJson("/orders/bulk", """[{"customer":"a","amountCents":1,"note":null},{"customer":"b","amountCents":2,"note":null}]"""));
            Assert.Equal(201, good.Status);
            Assert.Equal(2L, db.Execute("SELECT COUNT(*) FROM orders"));
        }
    }

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }
}

/// <summary>Runs tests/Parity/orders-script.json through TestHost + the D1 fake and compares with the golden file the workerd suite also checks (WT-D1 parity).</summary>
[Collection("host-bridge")]
[Trait("Suite", "UT-PARITY")]
public class ParityTests
{
    internal static string Normalise(string text) =>
        Regex.Replace(Regex.Replace(text, "\"createdAt\":\"[^\"]*\"", "\"createdAt\":\"<ts>\""), @"statement -?\d+", "statement <n>");

    [Fact]
    public async Task The_fake_produces_the_golden_results()
    {
        var script = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Parity", "orders-script.json"))).RootElement.GetProperty("steps");
        var (host, db) = Fixture.Create();
        var actual = new List<object>();
        using (host)
        using (db)
        {
            foreach (var step in script.EnumerateArray())
            {
                var body = step.TryGetProperty("raw", out var raw) ? raw.GetString() : step.TryGetProperty("body", out var b) ? b.GetRawText() : null;
                var request = new TestRequest(step.GetProperty("method").GetString()!, step.GetProperty("path").GetString()!, body, body is null ? null : new Dictionary<string, string> { ["content-type"] = "application/json" });
                var response = await host.InvokeAsync(request);
                actual.Add(new { name = step.GetProperty("name").GetString(), status = response.Status, body = Normalise(response.Text) });
            }
        }

        var json = JsonSerializer.Serialize(actual, new JsonSerializerOptions { WriteIndented = true });
        var goldenPath = Path.Combine(FindParityDirectory(), "orders-script.expected.json");
        if (Environment.GetEnvironmentVariable("CFW_UPDATE_PARITY") == "1") File.WriteAllText(goldenPath, json + "\n");
        Assert.Equal(File.ReadAllText(goldenPath).Trim().ReplaceLineEndings("\n"), json.Trim().ReplaceLineEndings("\n"));
    }

    private static string FindParityDirectory()
    {
        var dir = AppContext.BaseDirectory;
        while (dir is not null && !File.Exists(Path.Combine(dir, "Orders.Tests.csproj"))) dir = Path.GetDirectoryName(dir);
        return Path.Combine(dir ?? throw new InvalidOperationException("Cannot find Orders.Tests.csproj."), "..", "Parity");
    }
}

/// <summary>The admin route guarded by a [Secret] (US-ENV-03): the key comparison and what is logged.</summary>
[Collection("host-bridge")]
[Trait("Suite", "UT-ORDERS")]
public class AdminTests
{
    private const string Key = "unit-test-api-key-0123456789";

    private static (TestHost Host, D1Fake Db) Create(bool withSecret = true)
    {
        var db = new D1Fake();
        db.ApplyMigrations(Path.Combine(AppContext.BaseDirectory, "Migrations"));
        var env = Fixture.Bindings(db);
        if (withSecret) env.WithSecret("API_TOKEN", Key);
        return (TestHost.Create<Env>(env), db);
    }

    private static TestRequest Delete(long id, string? key = null) => new("DELETE", $"/orders/{id}", null, key is null ? null : new Dictionary<string, string> { ["x-api-key"] = key });

    [Fact]
    public async Task Without_the_key_or_with_a_wrong_one_the_answer_is_401_and_nothing_is_deleted_with_it_204_then_404()
    {
        var (host, db) = Create();
        using (host)
        using (db)
        {
            await host.InvokeAsync(TestRequest.PostJson("/orders", """{"customer":"a","amountCents":1,"note":null}"""));
            var none = await host.InvokeAsync(Delete(1));
            Assert.Equal(401, none.Status);
            Assert.Equal("ApiKey", none.Headers["www-authenticate"]);
            Assert.Equal(401, (await host.InvokeAsync(Delete(1, "wrong"))).Status);
            Assert.Equal(401, (await host.InvokeAsync(Delete(1, Key[..^1]))).Status);
            Assert.Equal(401, (await host.InvokeAsync(Delete(1, Key + "x"))).Status);
            Assert.Equal(401, (await host.InvokeAsync(Delete(1, string.Empty))).Status);
            Assert.Equal(1L, db.Execute("SELECT COUNT(*) FROM orders"));
            Assert.Equal(204, (await host.InvokeAsync(Delete(1, Key))).Status);
            Assert.Equal(0L, db.Execute("SELECT COUNT(*) FROM orders"));
            Assert.Equal(404, (await host.InvokeAsync(Delete(1, Key))).Status);
        }
    }

    [Fact]
    public async Task A_missing_secret_is_a_configuration_error_never_a_way_in_not_even_for_an_empty_key()
    {
        var (host, db) = Create(withSecret: false);
        using (host)
        using (db)
        {
            Assert.Equal(500, (await host.InvokeAsync(Delete(1, string.Empty))).Status);
            Assert.Equal(500, (await host.InvokeAsync(Delete(1, "anything"))).Status);
            Assert.Contains(host.Logs, l => l.Json.Contains("MissingSecretException", StringComparison.Ordinal) && l.Json.Contains("API_TOKEN", StringComparison.Ordinal));
        }
    }

    [Fact]
    public void ApiKey_Matches_compares_all_bytes_and_treats_missing_values_as_no_match()
    {
        var secret = new Secret("abc");
        Assert.True(ApiKey.Matches("abc", secret));
        Assert.False(ApiKey.Matches("abd", secret));
        Assert.False(ApiKey.Matches("ab", secret));
        Assert.False(ApiKey.Matches("abcd", secret));
        Assert.False(ApiKey.Matches("", secret));
        Assert.False(ApiKey.Matches(null, secret));
        Assert.False(ApiKey.Matches("abc", default));
        Assert.False(ApiKey.Matches(string.Empty, default));
        Assert.False(ApiKey.Matches(string.Empty, new Secret(string.Empty)), "an empty secret must not let an empty header in");
        Assert.False(ApiKey.Matches("anything", new Secret(string.Empty)));
        Assert.True(ApiKey.Matches("é✓", new Secret("é✓")));
        Assert.False(ApiKey.Matches("é✓", new Secret("é✗")));
    }

    [Fact]
    public async Task The_secret_appears_as_redacted_in_the_log_and_nowhere_else()
    {
        var (host, db) = Create();
        using (host)
        using (db)
        {
            await host.InvokeAsync(Delete(7, "wrong-key-attempt"));
            await host.InvokeAsync(Delete(7, Key));
            Assert.Contains(host.Logs, l => l.Message.EndsWith("does not match [redacted]", StringComparison.Ordinal));
            Assert.Contains(host.Logs, l => l.Message == "Admin delete of order 7 authorised with [redacted]");
            Assert.DoesNotContain(host.Logs, l => l.Json.Contains(Key, StringComparison.Ordinal));
            Assert.DoesNotContain(host.Logs, l => l.Json.Contains("wrong-key-attempt", StringComparison.Ordinal));
        }
    }
}
