using Cloudflare.Workers.Testing;

namespace Cloudflare.Workers.Tests;

/// <summary>A test Worker run: the fake host, a migrated D1 fake bound as DB, vars and secrets.</summary>
internal sealed class TestApp : IDisposable
{
    internal const string SecretValue = "s3cr3t-value-DO-NOT-LEAK";

    private TestApp(TestHost host, D1Fake db)
    {
        Host = host;
        Db = db;
    }

    internal TestHost Host { get; }

    internal D1Fake Db { get; }

    internal static TestApp Create(Action<TestEnv>? configure = null, TimeProvider? time = null, bool migrate = true, D1TransportMode mode = D1TransportMode.Automatic)
    {
        var db = new D1Fake { Mode = mode };
        if (migrate) db.ApplyMigrations(Path.Combine(AppContext.BaseDirectory, "Migrations"));
        var env = TestEnv.Create().WithD1("DB", db).WithSecret("PAYMENTS_API_KEY", SecretValue);
        configure?.Invoke(env);
        return new TestApp(TestHost.Create(env, time), db);
    }

    internal Task<TestResponse> Get(string url) => Host.InvokeAsync(TestRequest.Get(url));

    internal Task<TestResponse> PostJson(string url, string json) => Host.InvokeAsync(TestRequest.PostJson(url, json));

    internal Cloudflare.Workers.D1.D1Database Database => new(Host.EnvHandle, "DB");

    public void Dispose()
    {
        Host.Dispose();
        Db.Dispose();
    }
}
