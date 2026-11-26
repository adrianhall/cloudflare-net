using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>
/// Runs the node:test files in tools/ (MT-LOADER-PATCH, MT-SIZE-GATE, scan and config tool cases). They need a real publish output of the
/// hello fixture for the mutated-fixture cases; the shared fixture provides it through CFW_PUBLISH_DIR.
/// </summary>
[Collection("published-hello")]
[Trait("Suite", "MT-LOADER-PATCH")]
public class ToolTests(PublishedHelloFixture hello)
{
    [Fact]
    public void Node_tool_tests_pass()
    {
        Assert.True(hello.PublishResult.Succeeded, hello.PublishResult.Output);
        var env = new Dictionary<string, string?>
        {
            ["CFW_PUBLISH_DIR"] = hello.PublishDir,
            ["CFW_WORKER_DIR"] = hello.WorkerDir,
            ["CFW_TOOLS_DIR"] = Repo.Tools,
        };
        var result = ProcessRunner.Run("node", ["--test", "--test-timeout=300000", Path.Combine(AppContext.BaseDirectory, "tools", "*.test.mjs")], AppContext.BaseDirectory, TimeSpan.FromMinutes(10), env);
        Assert.True(result.Succeeded, result.Output);
        Assert.Contains("fail 0", result.Output);
    }
}
