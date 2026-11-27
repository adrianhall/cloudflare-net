using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Diagnostics;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

/// <summary>MT-AOT-HINT, the analyzer half (CFW2012, DEC-66): when the hint is reported and when it is not. The build half (NoWarn, TreatWarningsAsErrors) is in Sdk.IntegrationTests.</summary>
public class AotHintTests
{
    private const string WithContext = """
        using System.Text.Json.Serialization;
        namespace Demo;
        public sealed record Thing(int X);
        [JsonSerializable(typeof(Thing))]
        public partial class AppJson : JsonSerializerContext { }
        """;

    private static async Task<Diagnostic[]> Run(string source, bool worker, params (string Key, string Value)[] properties)
    {
        var options = properties.Length == 0 && worker
            ? GeneratorHarness.Options(true)
            : GeneratorHarness.OptionsWith(properties.ToDictionary(p => $"build_property.{p.Key}", p => p.Value));
        if (!worker) options = GeneratorHarness.Options(false);
        var compilation = GeneratorHarness.Compile(source);
        var diagnostics = await compilation.WithAnalyzers([new AotHintAnalyzer()], options).GetAnalyzerDiagnosticsAsync();
        Assert.DoesNotContain(diagnostics, d => d.Id == "AD0001");
        return [.. diagnostics];
    }

    [Fact]
    public async Task It_is_an_Info_hint_once_for_a_Worker_project_with_a_JsonSerializerContext_and_AOT_unset()
    {
        var hint = Assert.Single(await Run(WithContext + "\n[JsonSerializable(typeof(int))] public partial class Other : JsonSerializerContext { }", worker: true));
        Assert.Equal("CFW2012", hint.Id);
        Assert.Equal(DiagnosticSeverity.Info, hint.Severity);
        Assert.Contains("NoWarn=CFW2012", hint.GetMessage());
        Assert.Contains("CloudflareAotHint", hint.GetMessage());
    }

    [Theory]
    [InlineData("CloudflareAotSpecified", "true")]
    [InlineData("CloudflareAotHint", "false")]
    public async Task It_is_not_reported_when_AOT_was_set_either_way_or_the_hint_is_off(string key, string value) =>
        Assert.Empty(await Run(WithContext, worker: true, (key, value)));

    [Fact]
    public async Task It_is_reported_when_the_properties_say_unset_and_hint_on() =>
        Assert.Single(await Run(WithContext, worker: true, ("CloudflareAotSpecified", "false"), ("CloudflareAotHint", "true"), ("CloudflareWorkerProject", "true")));

    [Fact]
    public async Task It_is_not_reported_without_System_Text_Json_source_generation() =>
        Assert.Empty(await Run("namespace Demo; public sealed record Thing(int X);", worker: true));

    [Fact]
    public async Task It_is_not_reported_in_a_project_that_is_not_a_Worker_project() =>
        Assert.Empty(await Run(WithContext, worker: false));
}
