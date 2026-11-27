using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>
/// MT-AOT-HINT (CFW2012, DEC-66), the build half: real builds of a Worker project with a <c>JsonSerializerContext</c>. The hint is reported (Info) when <c>CloudflareAot</c> is unset, also under
/// <c>TreatWarningsAsErrors</c> (it is never a warning or an error); not when <c>CloudflareAot</c> is <c>true</c> or <c>false</c>, with <c>CloudflareAotHint=false</c>, with
/// <c>NoWarn=CFW2012</c>, or for a project without System.Text.Json source generation.
/// </summary>
[Collection("process-heavy")]
[Trait("Suite", "MT-AOT-HINT")]
public class AotHintBuildTests
{
    private const string Context = """
        using System.Text.Json.Serialization;
        public sealed record Thing(int X);
        [JsonSerializable(typeof(Thing))]
        public partial class AppJson : JsonSerializerContext { }
        """;

    private static (ProcessRunner.Result Result, string Sarif) Build(string attributes, string? source = Context)
    {
        using var project = FixtureProject.Create("aothint", "", extraSource: source, projectAttributes: attributes);
        var sarif = project.Path_("hint.sarif");
        var result = project.Dotnet("build", "--nologo", $"-p:ErrorLog={sarif}");
        return (result, File.Exists(sarif) ? File.ReadAllText(sarif) : string.Empty);
    }

    [Fact]
    public void Unset_reports_the_hint_as_information_and_the_build_succeeds()
    {
        var (result, sarif) = Build("");
        Assert.True(result.Succeeded, result.Output);
        Assert.Contains("\"CFW2012\"", sarif);
        Assert.Contains("\"level\": \"note\"", sarif[sarif.IndexOf("\"CFW2012\"", StringComparison.Ordinal)..][..600]);
        Assert.DoesNotContain("warning CFW2012", result.Output);
        Assert.DoesNotContain("error CFW2012", result.Output);
    }

    [Fact]
    public void It_is_never_a_warning_or_an_error_even_under_TreatWarningsAsErrors()
    {
        var (result, sarif) = Build("<TreatWarningsAsErrors>true</TreatWarningsAsErrors><WarningsAsErrors>nullable</WarningsAsErrors>");
        Assert.True(result.Succeeded, result.Output);
        Assert.Contains("\"CFW2012\"", sarif);
    }

    [Theory]
    [InlineData("<CloudflareAot>true</CloudflareAot>")]
    [InlineData("<CloudflareAot>false</CloudflareAot>")]
    [InlineData("<CloudflareAotHint>false</CloudflareAotHint>")]
    [InlineData("<NoWarn>$(NoWarn);CFW2012</NoWarn>")]
    public void It_is_not_reported_when_AOT_is_set_either_way_the_hint_is_off_or_the_id_is_in_NoWarn(string attributes)
    {
        var (result, sarif) = Build(attributes);
        Assert.True(result.Succeeded, result.Output);
        Assert.DoesNotContain("\"CFW2012\"", sarif);
    }

    [Fact]
    public void It_is_not_reported_for_a_project_without_System_Text_Json_source_generation()
    {
        var (result, sarif) = Build("", source: "public sealed record Thing(int X);");
        Assert.True(result.Succeeded, result.Output);
        Assert.DoesNotContain("\"CFW2012\"", sarif);
    }
}
