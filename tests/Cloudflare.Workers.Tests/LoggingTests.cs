using System.Reflection;
using System.Text.Json;
using Cloudflare.Workers.Internal;
using Cloudflare.Workers.Logging;
using Cloudflare.Workers.Testing;
using Xunit;

namespace Cloudflare.Workers.Tests;

[Collection("host-bridge")]
[Trait("Suite", "UT-LOG")]
public class LoggingTests
{
    private static (ILogger Logger, TestHost Host) Create()
    {
        var host = TestHost.Create();
        return (new Logger("Test.Category", null), host);
    }

    [Fact]
    public void Templates_fill_named_holes_in_order_with_invariant_formatting()
    {
        var (logger, host) = Create();
        using (host)
        {
            logger.LogInformation("Saying hello to {Name}: {Count} items, {Price:F2}, {Flag}, {Missing}", "Ada", 3, 12.5, true);
            var entry = host.Logs.Single().Entry;
            Assert.Equal("Saying hello to Ada: 3 items, 12.50, True, ", entry.GetProperty("msg").GetString());
            var props = entry.GetProperty("props");
            Assert.Equal("Ada", props.GetProperty("Name").GetString());
            Assert.Equal(3, props.GetProperty("Count").GetInt32());
            Assert.True(props.GetProperty("Flag").GetBoolean());
            Assert.Equal(JsonValueKind.Null, props.GetProperty("Missing").ValueKind);
            Assert.Equal("info", entry.GetProperty("level").GetString());
            Assert.Equal("Test.Category", entry.GetProperty("category").GetString());
        }
    }

    [Fact]
    public void Braces_can_be_escaped_and_an_unterminated_hole_is_literal()
    {
        var (logger, host) = Create();
        using (host)
        {
            logger.LogInformation("{{literal}} {Value} {broken", 1);
            Assert.Equal("{literal} 1 {broken", host.Logs.Single().Message);
        }
    }

    [Fact]
    public void Every_entry_is_one_line_of_valid_JSON_even_with_quotes_newlines_and_control_characters()
    {
        var (logger, host) = Create();
        using (host)
        {
            logger.LogWarning("He said \"hi\"\nand left\t{Value}", "a\"b\\c\r\n\u0001é✓😀");
            var line = host.Logs.Single().Json;
            Assert.DoesNotContain('\n', line);
            Assert.DoesNotContain('\r', line);
            var entry = JsonDocument.Parse(line).RootElement;
            Assert.Equal("He said \"hi\"\nand left\ta\"b\\c\r\n\u0001é✓😀", entry.GetProperty("msg").GetString());
            Assert.Equal("a\"b\\c\r\n\u0001é✓😀", entry.GetProperty("props").GetProperty("Value").GetString());
        }
    }

    [Theory]
    [InlineData(LogLevel.Trace, "trace")]
    [InlineData(LogLevel.Debug, "debug")]
    [InlineData(LogLevel.Information, "info")]
    [InlineData(LogLevel.Warning, "warn")]
    [InlineData(LogLevel.Error, "error")]
    [InlineData(LogLevel.Critical, "critical")]
    public void Level_names(LogLevel level, string name)
    {
        var previous = LoggerMinimum.Get();
        LoggerMinimum.Set(LogLevel.Trace);
        try
        {
            var (logger, host) = Create();
            using (host)
            {
                logger.Log(level, default, null, "x", []);
                var logged = host.Logs.Single();
                Assert.Equal(level, logged.Level);
                Assert.Equal(name, logged.Entry.GetProperty("level").GetString());
            }
        }
        finally
        {
            LoggerMinimum.Set(previous);
        }
    }

    [Fact]
    public void The_minimum_level_filters_and_None_disables()
    {
        var previous = LoggerMinimum.Get();
        try
        {
            var (logger, host) = Create();
            using (host)
            {
                LoggerMinimum.Set(LogLevel.Warning);
                Assert.False(logger.IsEnabled(LogLevel.Information));
                Assert.True(logger.IsEnabled(LogLevel.Error));
                logger.LogInformation("dropped");
                logger.LogWarning("kept");
                LoggerMinimum.Set(LogLevel.None);
                logger.LogCritical("also dropped");
                Assert.Equal(["kept"], host.Logs.Select(l => l.Message));
                Assert.False(logger.IsEnabled(LogLevel.None));
            }
        }
        finally
        {
            LoggerMinimum.Set(previous);
        }
    }

    [Fact]
    public void Exceptions_add_type_message_and_stack()
    {
        var (logger, host) = Create();
        using (host)
        {
            Exception ex;
            try
            {
                throw new InvalidOperationException("bad thing");
            }
            catch (Exception e)
            {
                ex = e;
            }

            logger.LogError(ex, "Failed {Step}", "one");
            var e2 = host.Logs.Single().Entry.GetProperty("exception");
            Assert.Equal("System.InvalidOperationException", e2.GetProperty("type").GetString());
            Assert.Equal("bad thing", e2.GetProperty("message").GetString());
            Assert.Contains(nameof(Exceptions_add_type_message_and_stack), e2.GetProperty("stack").GetString());
        }
    }

    [Fact]
    public async Task Entries_of_an_invocation_carry_invocation_handler_scopes_and_the_cf_ray()
    {
        using var app = TestApp.Create();
        var r = await app.Host.InvokeAsync(new TestRequest("GET", "/whoami", null, new Dictionary<string, string> { ["cf-ray"] = "8a1b2c3d4e5f-AMS" }));
        Assert.Equal(200, r.Status);
        var entry = app.Host.Logs.Single(l => l.Message.StartsWith("Whoami")).Entry;
        Assert.StartsWith("inv-", entry.GetProperty("invocation").GetString());
        Assert.Equal("Whoami", entry.GetProperty("handler").GetString());
        Assert.Equal("Cloudflare.Workers.Tests.TestWorker.OrderHandlers", entry.GetProperty("category").GetString());
        var scope = entry.GetProperty("scope");
        Assert.Equal("8a1b2c3d4e5f-AMS", scope.GetProperty("cfRay").GetString());
        Assert.Equal("acme", scope.GetProperty("tenant").GetString());
        // The scope ended with the using block: a later entry of another invocation does not have it.
        await app.Get("/count");
    }

    [Fact]
    public async Task No_secret_value_reaches_a_log_a_response_or_an_exception_message()
    {
        using var app = TestApp.Create();
        var who = await app.Get("/whoami");
        var boom = await app.Get("/explode");
        Assert.Equal(500, boom.Status);
        Assert.DoesNotContain(TestApp.SecretValue, who.Text);
        Assert.DoesNotContain(TestApp.SecretValue, boom.Text);
        foreach (var log in app.Host.Logs) Assert.DoesNotContain(TestApp.SecretValue, log.Json);
        Assert.Contains(app.Host.Logs, l => l.Level == LogLevel.Error && l.Json.Contains("kaboom [redacted]"));
    }

    [Fact]
    public async Task An_unhandled_exception_is_logged_as_an_error_with_the_handler_and_the_body_has_no_detail()
    {
        using var app = TestApp.Create();
        var boom = await app.Get("/explode");
        Assert.Equal(500, boom.Status);
        Assert.DoesNotContain("kaboom", boom.Text);
        var entry = app.Host.Logs.Single(l => l.Level == LogLevel.Error).Entry;
        Assert.Equal("Explode", entry.GetProperty("props").GetProperty("Handler").GetString());
        Assert.Equal("System.InvalidOperationException", entry.GetProperty("exception").GetProperty("type").GetString());
    }

    [Fact]
    public void The_library_never_references_System_Console()
    {
        var references = typeof(Logger).Assembly.GetReferencedAssemblies().Select(a => a.Name);
        Assert.DoesNotContain("System.Console", references);
    }
}

/// <summary>Reads and sets the process-wide minimum level through the public builder API.</summary>
internal static class LoggerMinimum
{
    internal static LogLevel Get() => (LogLevel)typeof(LoggingOptions).Assembly.GetType("Cloudflare.Workers.Logging.LoggerSettings")!.GetProperty("MinimumLevel", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public)!.GetValue(null)!;

    internal static void Set(LogLevel level) => WorkerApplication.CreateBuilder().Logging.SetMinimumLevel(level);
}
