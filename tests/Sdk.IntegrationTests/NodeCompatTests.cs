using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>
/// MT-NODECOMPAT (US-RT-09, CFW2010): the publish-time heuristic scan of <c>cloudflare.config.ts</c>. A real publish of the hello fixture with different configs: a config that re-enables Node
/// compat, one that omits the flags with a compat date from 2026-08-04, the template's own flags, and a computed config (which the scan cannot see; the predeploy check of the evaluated config
/// is covered by WT-NODECOMPAT).
/// </summary>
[Collection("process-heavy")]
[Trait("Suite", "MT-NODECOMPAT")]
public class NodeCompatTests
{
    private static string Config(string date, string? flags) => $$"""
        import { defineConfig } from "cf/config";
        export default defineConfig({
          worker: {
            name: "fixture-worker",
            compatibilityDate: "{{date}}",
            {{(flags is null ? "" : $"compatibilityFlags: {flags},")}}
            entrypoint: "./bin/worker/worker.mjs",
          },
        });
        """;

    private static ProcessRunner.Result PublishWith(string config)
    {
        using var project = FixtureProject.Create("nodecompat", "", projectAttributes: "<CloudflareSizeBudgetKB>6144</CloudflareSizeBudgetKB>");
        File.WriteAllText(project.Path_("cloudflare.config.ts"), config);
        return project.Dotnet("publish", "-c", "Release", "--nologo");
    }

    [Fact]
    public void A_config_that_re_enables_node_compat_is_a_CFW2010_warning_and_the_publish_still_succeeds()
    {
        var result = PublishWith(Config("2026-11-17", "[\"nodejs_compat\", \"no_nodejs_compat_v2\"]"));
        Assert.True(result.Succeeded, result.Output);
        Assert.Contains("warning CFW2010", result.Output);
        Assert.Contains("the config enables nodejs_compat", result.Output);
        Assert.Contains("cloudflare.config.ts", result.Output);
    }

    [Fact]
    public void A_compat_date_from_2026_08_04_without_the_flags_is_a_CFW2010_warning()
    {
        var omitted = PublishWith(Config("2026-11-17", null));
        Assert.True(omitted.Succeeded, omitted.Output);
        Assert.Contains("warning CFW2010", omitted.Output);
        Assert.Contains("sets no compatibilityFlags", omitted.Output);
        var half = PublishWith(Config("2026-08-04", "[\"no_nodejs_compat\"]"));
        Assert.Contains("warning CFW2010", half.Output);
        Assert.Contains("lack no_nodejs_compat_v2", half.Output);
    }

    [Fact]
    public void The_templates_flags_and_an_older_compat_date_raise_nothing()
    {
        Assert.DoesNotContain("CFW2010", PublishWith(Config("2026-11-17", "[\"no_nodejs_compat\", \"no_nodejs_compat_v2\"]")).Output);
        Assert.DoesNotContain("CFW2010", PublishWith(Config("2026-08-03", null)).Output);
    }

    [Fact]
    public void A_computed_config_is_beyond_the_heuristic_scan_and_raises_nothing()
    {
        var computed = Config("2026-11-17", "[...extraFlags]").Replace("export default", "const extraFlags = [\"nodejs_\" + \"compat\"];\nexport default");
        var result = PublishWith(computed);
        Assert.True(result.Succeeded, result.Output);
        Assert.DoesNotContain("CFW2010", result.Output);
    }
}
