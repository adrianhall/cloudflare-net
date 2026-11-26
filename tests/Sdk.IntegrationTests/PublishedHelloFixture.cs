using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>Publishes the hello fixture once; the layout, scan, determinism and loader-patch tests share it.</summary>
public sealed class PublishedHelloFixture : IAsyncLifetime
{
    internal FixtureProject Project { get; private set; } = null!;

    internal ProcessRunner.Result PublishResult { get; private set; } = null!;

    internal string WorkerDir => Project.Path_("bin", "worker");

    internal string ReportsDir => Project.Path_("bin", "worker.reports");

    internal string PublishDir => Project.Path_("bin", "Release", "net11.0", "publish");

    public ValueTask InitializeAsync()
    {
        Project = FixtureProject.Create("hello", "", projectAttributes: "<CloudflareSizeBudgetKB>6144</CloudflareSizeBudgetKB>");
        PublishResult = Project.Dotnet("publish", "-c", "Release", "--nologo");
        return ValueTask.CompletedTask;
    }

    public ValueTask DisposeAsync()
    {
        Project.Dispose();
        return ValueTask.CompletedTask;
    }
}

[CollectionDefinition("published-hello", DisableParallelization = true)]
public sealed class PublishedHelloCollection : ICollectionFixture<PublishedHelloFixture>;

[CollectionDefinition("process-heavy", DisableParallelization = true)]
public sealed class ProcessHeavyCollection;
