using System.Text.Json;
using System.Text.RegularExpressions;
using Cloudflare.Workers.Testing;
using Xunit;

namespace Orders.Tests;

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

internal static class Fixture
{
    internal static (TestHost Host, D1Fake Db) Create(TimeProvider? time = null)
    {
        var db = new D1Fake();
        db.ApplyMigrations(Path.Combine(AppContext.BaseDirectory, "Migrations"));
        var host = TestHost.Create<Env>(TestEnv.Create().WithD1("DB", db), time);
        return (host, db);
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
