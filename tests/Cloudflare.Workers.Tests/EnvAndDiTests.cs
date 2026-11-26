using Cloudflare.Workers.Bindings;
using Cloudflare.Workers.Logging;
using Cloudflare.Workers.Testing;
using Cloudflare.Workers.Tests.TestWorker;
using Xunit;

namespace Cloudflare.Workers.Tests;

[Collection("host-bridge")]
[Trait("Suite", "UT-ENV")]
public class EnvTests
{
    [Fact]
    public void Vars_use_the_environment_value_then_the_default_and_throw_without_either()
    {
        using var app = TestApp.Create(env => env.WithVar("REGION", "weur"));
        var env = new Env(app.Host.EnvHandle);
        Assert.Equal("https://api.example.test", env.ApiOrigin); // default
        Assert.Equal("weur", env.Region); // provided, no default
        using var other = TestApp.Create();
        Assert.Throws<MissingBindingException>(() => new Env(other.Host.EnvHandle).Region);
    }

    [Fact]
    public void A_provided_var_overrides_the_default()
    {
        using var app = TestApp.Create(env => env.WithVar("API_ORIGIN", "https://override.test"));
        Assert.Equal("https://override.test", new Env(app.Host.EnvHandle).ApiOrigin);
    }

    [Fact]
    public void A_secret_is_redacted_everywhere_but_Reveal()
    {
        using var app = TestApp.Create();
        var secret = new Env(app.Host.EnvHandle).PaymentsApiKey;
        Assert.Equal("[redacted]", secret.ToString());
        Assert.Equal("[redacted]", $"{secret}");
        Assert.DoesNotContain(TestApp.SecretValue, secret.ToString());
        Assert.Equal(TestApp.SecretValue, secret.Reveal());
        Assert.True(secret.HasValue);
        Assert.False(default(Secret).HasValue);
        Assert.Throws<InvalidOperationException>(() => default(Secret).Reveal());
    }

    [Fact]
    public void A_missing_secret_throws_naming_the_secret_never_a_value()
    {
        using var app = TestApp.Create();
        var e = Assert.Throws<MissingSecretException>(() => new Env(app.Host.EnvHandle).Token);
        Assert.Equal("OPTIONAL_TOKEN", e.Name);
        Assert.Contains("OPTIONAL_TOKEN", e.Message);
        Assert.DoesNotContain(TestApp.SecretValue, e.Message);
    }

    [Fact]
    public async Task The_generated_Env_extension_property_gives_handlers_the_typed_Env_and_a_missing_secret_is_a_500()
    {
        using var app = TestApp.Create();
        var who = await app.Get("/whoami");
        Assert.Equal(200, who.Status);
        Assert.StartsWith("https://api.example.test|[redacted]|", who.Text);
        Assert.EndsWith("|https://api.example.test", who.Text);
        var missing = await app.Get("/missing-secret");
        Assert.Equal(500, missing.Status);
        Assert.Contains(app.Host.Logs, l => l.Json.Contains("MissingSecretException") && l.Json.Contains("OPTIONAL_TOKEN"));
    }

    [Fact]
    public void The_env_property_names_follow_the_binding_rule_in_the_manifest_of_the_generator_tests()
    {
        // The rule itself is covered by GT-ENV; here: the runtime reads the env name, not the property name.
        using var app = TestApp.Create(env => env.WithVar("Region", "wrong-case"));
        Assert.Throws<MissingBindingException>(() => new Env(app.Host.EnvHandle).Region);
    }
}

[Collection("host-bridge")]
[Trait("Suite", "UT-DI")]
public class DependencyInjectionTests
{
    [Fact]
    public async Task Scoped_services_live_for_one_invocation_and_transients_are_new_each_time()
    {
        using var app = TestApp.Create();
        var first = (await app.Get("/whoami")).Text.Split('|');
        var second = (await app.Get("/whoami")).Text.Split('|');
        Assert.Equal(long.Parse(first[2]) + 1, long.Parse(second[2])); // OrderService: one new instance per invocation
        Assert.Equal("False", first[3]); // two Transient parameters are two instances
    }

    [Fact]
    public async Task The_singleton_is_created_once_and_gets_the_test_TimeProvider()
    {
        var time = new FixedTime(new DateTimeOffset(2026, 11, 26, 12, 0, 0, TimeSpan.Zero));
        using var app = TestApp.Create(time: time);
        var created = await app.PostJson("/orders", """{"customer":"Ada","amountCents":1250,"note":null}""");
        Assert.Equal(201, created.Status);
        Assert.Contains(app.Host.Logs, l => l.Message.Contains($"at {time.GetUtcNow().ToUnixTimeSeconds()}"));
    }

    [Fact]
    public async Task ILogger_of_T_has_the_category_of_the_requesting_type_and_IFetch_is_the_scripted_fetch()
    {
        using var app = TestApp.Create();
        app.Host.Fetch.Respond("https://api.example.test/ping", FakeFetchResponse.Ok("pong"));
        var up = await app.Get("/upstream");
        Assert.Equal("upstream 200 pong", up.Text);
        Assert.Equal("https://api.example.test/ping", Assert.Single(app.Host.Fetch.Requests).Url);
        await app.PostJson("/orders", """{"customer":"Ada","amountCents":1,"note":null}""");
        Assert.Contains(app.Host.Logs, l => l.Json.Contains("\"category\":\"Cloudflare.Workers.Tests.TestWorker.OrderService\""));
    }

    [Fact]
    public async Task An_unrouted_fetch_fails_the_handler_with_a_500()
    {
        using var app = TestApp.Create();
        var r = await app.Get("/upstream");
        Assert.Equal(500, r.Status);
    }

    private sealed class FixedTime(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }
}
