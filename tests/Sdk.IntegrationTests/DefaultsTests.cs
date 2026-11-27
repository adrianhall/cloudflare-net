using System.Text.Json;
using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

[Collection("process-heavy")]
[Trait("Suite", "MT-SDK-DEFAULTS")]
public class DefaultsTests
{
    private static readonly string[] Properties =
    [
        "RuntimeIdentifier", "SelfContained", "UseMonoRuntime", "WasmEnableThreads", "BlazorWebAssemblyJiterpreter", "WasmEnableWebcil", "RunAOTCompilation",
        "PublishTrimmed", "TrimMode", "InvariantGlobalization", "InvariantTimezone", "UseSystemResourceKeys", "EventSourceSupport", "DebuggerSupport",
        "MetadataUpdaterSupport", "NullabilityInfoContextSupport", "EnableUnsafeBinaryFormatterSerialization", "WasmBuildNative", "WasmBundlerFriendlyBootConfig",
        "GenerateDocumentationFile", "Nullable", "ImplicitUsings", "LangVersion", "EnableTrimAnalyzer", "EnableAotAnalyzer", "OutputType", "AllowUnsafeBlocks",
        "EmitCompilerGeneratedFiles", "CloudflareAot", "CloudflareAotHint", "CloudflareSizeBudgetKB", "CloudflareSizeBudgetMode", "CloudflareGcNurseryMB",
        "CloudflareLockTimeoutMs", "CloudflareHoldTimeoutMs", "CloudflareAllowUntestedRuntime", "CloudflareMaxBodyBytes", "CloudflareMaxOutboundParkMs", "CloudflareDetailedErrors",
        "CloudflareConfigFragmentPath", "CloudflareVerifyGeneratedConfig", "CloudflareWorkerDir", "CloudflareTestHooks", "CloudflarePublish", "CloudflareSdkVersion", "CompilerGeneratedFilesOutputPath",
    ];

    private static Dictionary<string, string> Evaluate(FixtureProject project, params string[] extra)
    {
        var args = new List<string> { "msbuild", "Fixture.csproj", "-nologo", $"-getProperty:{string.Join(',', Properties)}" };
        args.AddRange(extra);
        var result = project.Dotnet(args.ToArray());
        Assert.True(result.Succeeded, result.Output);
        var json = result.Output[result.Output.IndexOf('{')..];
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.GetProperty("Properties").EnumerateObject().ToDictionary(p => p.Name, p => p.Value.GetString() ?? "");
    }

    [Fact]
    public void Publish_defaults_match_the_spec_table()
    {
        using var project = FixtureProject.Create("defaults", withHandlers: false);
        var p = Evaluate(project, "-p:CloudflarePublish=true");
        var expected = new Dictionary<string, string>
        {
            ["RuntimeIdentifier"] = "browser-wasm", ["UseMonoRuntime"] = "true", ["WasmEnableThreads"] = "false", ["BlazorWebAssemblyJiterpreter"] = "false",
            ["WasmEnableWebcil"] = "false", ["RunAOTCompilation"] = "false", ["PublishTrimmed"] = "true", ["TrimMode"] = "full", ["InvariantGlobalization"] = "true",
            ["InvariantTimezone"] = "true", ["UseSystemResourceKeys"] = "true", ["EventSourceSupport"] = "false", ["DebuggerSupport"] = "false",
            ["MetadataUpdaterSupport"] = "false", ["NullabilityInfoContextSupport"] = "false", ["EnableUnsafeBinaryFormatterSerialization"] = "false",
            ["WasmBuildNative"] = "true", ["WasmBundlerFriendlyBootConfig"] = "true", ["GenerateDocumentationFile"] = "true", ["Nullable"] = "enable",
            ["ImplicitUsings"] = "enable", ["LangVersion"] = "latest", ["EnableTrimAnalyzer"] = "true", ["EnableAotAnalyzer"] = "true", ["OutputType"] = "Exe",
            ["AllowUnsafeBlocks"] = "true", ["EmitCompilerGeneratedFiles"] = "true", ["CloudflareAot"] = "false", ["CloudflareAotHint"] = "true",
            ["CloudflareSizeBudgetKB"] = "32768", ["CloudflareSizeBudgetMode"] = "Error", ["CloudflareGcNurseryMB"] = "2", ["CloudflareLockTimeoutMs"] = "30000",
            ["CloudflareHoldTimeoutMs"] = "60000", ["CloudflareAllowUntestedRuntime"] = "false", ["CloudflareMaxBodyBytes"] = "4194304", ["CloudflareMaxOutboundParkMs"] = "30000", ["CloudflareDetailedErrors"] = "false",
            ["CloudflareConfigFragmentPath"] = "cloudflare.dotnet.ts", ["CloudflareTestHooks"] = "false", ["CloudflareVerifyGeneratedConfig"] = "false", ["CloudflarePublish"] = "true", ["CloudflareSdkVersion"] = Repo.Version,
        };
        foreach (var (name, value) in expected) Assert.Equal(value, p[name]);
        Assert.Equal(project.Path_("bin", "worker"), p["CloudflareWorkerDir"]);
        Assert.EndsWith("generated", p["CompilerGeneratedFilesOutputPath"].TrimEnd('/'));
    }

    [Fact]
    public void A_host_build_is_an_ordinary_framework_dependent_build()
    {
        using var project = FixtureProject.Create("hostdefaults", withHandlers: false);
        var p = Evaluate(project);
        Assert.NotEqual("browser-wasm", p["RuntimeIdentifier"]);
        Assert.Equal("false", p["CloudflarePublish"]);
        Assert.Equal("false", p["SelfContained"]);
        Assert.Equal("false", p["PublishTrimmed"]);
        Assert.Equal("false", p["UseMonoRuntime"]);
        Assert.NotEqual("false", p["EmitCompilerGeneratedFiles"]);
    }

    [Fact]
    public void Properties_set_in_the_project_override_the_defaults()
    {
        using var project = FixtureProject.Create("overrides", withHandlers: false,
            projectAttributes: "<InvariantGlobalization>false</InvariantGlobalization><TrimMode>partial</TrimMode><CloudflareAot>true</CloudflareAot><CloudflareSizeBudgetKB>20480</CloudflareSizeBudgetKB><CloudflareWorkerDir>$(MSBuildProjectDirectory)/out/w</CloudflareWorkerDir><CloudflareLockTimeoutMs>1234</CloudflareLockTimeoutMs>");
        var p = Evaluate(project, "-p:CloudflarePublish=true");
        Assert.Equal("false", p["InvariantGlobalization"]);
        Assert.Equal("partial", p["TrimMode"]);
        Assert.Equal("true", p["RunAOTCompilation"]);
        Assert.Equal("true", p["WasmBuildNative"]); // AOT needs the relink
        Assert.Equal("20480", p["CloudflareSizeBudgetKB"]);
        Assert.Equal(project.Path_("out", "w"), p["CloudflareWorkerDir"]);
        Assert.Equal("1234", p["CloudflareLockTimeoutMs"]);
    }
}
