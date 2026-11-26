using Cloudflare.Workers.Testing;
using Xunit;

namespace Jobs.Tests;

[CollectionDefinition("host-bridge", DisableParallelization = true)]
public sealed class HostBridgeCollection;

/// <summary>A test Worker run: the Jobs sample over KV, R2 and queue fakes.</summary>
internal sealed class JobsApp : IDisposable
{
    internal JobsApp(TimeProvider? time = null)
    {
        Kv = new KvFake();
        Files = new R2Fake();
        Jobs = new QueueFake();
        Mails = new QueueFake();
        Host = TestHost.Create<Env>(TestEnv.Create().WithKv("CACHE", Kv).WithR2("UPLOADS", Files).WithQueue("JOBS", Jobs).WithQueue("MAILS", Mails), time);
        Env = new Env(Host.EnvHandle);
    }

    internal TestHost Host { get; }

    internal Env Env { get; }

    internal KvFake Kv { get; }

    internal R2Fake Files { get; }

    internal QueueFake Jobs { get; }

    internal QueueFake Mails { get; }

    internal Task<TestResponse> Send(string method, string path, string? body = null, IReadOnlyDictionary<string, string>? headers = null) => Host.InvokeAsync(new TestRequest(method, path, body, headers));

    public void Dispose() => Host.Dispose();
}

/// <summary>A time provider the test moves by hand.</summary>
internal sealed class ManualTime(DateTimeOffset start) : TimeProvider
{
    private DateTimeOffset _now = start;

    public override DateTimeOffset GetUtcNow() => _now;

    internal void Advance(TimeSpan by) => _now += by;
}
