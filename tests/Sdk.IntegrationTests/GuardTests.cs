using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

[Collection("process-heavy")]
[Trait("Suite", "MT-SDK-GUARDS")]
public class GuardTests
{
    [Fact]
    public void Publishing_with_msbuild_without_CloudflarePublish_is_CFW3001()
    {
        using var project = FixtureProject.Create("guard1");
        Assert.True(project.Dotnet("restore", "--nologo").Succeeded);
        var result = project.Dotnet("msbuild", "-nologo", "-t:Publish", "-p:Configuration=Release");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW3001", result.Output);
    }

    [Fact]
    public void Publishing_with_msbuild_and_CloudflarePublish_true_produces_the_browser_wasm_worker()
    {
        using var project = FixtureProject.Create("guard2");
        var result = project.Dotnet("msbuild", "-nologo", "-restore", "-t:Publish", "-p:Configuration=Release", "-p:CloudflarePublish=true");
        Assert.True(result.Succeeded, result.Output);
        Assert.True(File.Exists(project.Path_("bin", "worker", "worker.mjs")), result.Output);
        Assert.True(File.Exists(project.Path_("bin", "worker", "dotnet", "dotnet.native.wasm")));
        Assert.DoesNotContain("error CFW", result.Output);
    }

    [Fact]
    public void Publishing_with_another_runtime_identifier_is_CFW3002()
    {
        using var project = FixtureProject.Create("guard3");
        var result = project.Dotnet("publish", "-c", "Release", "-r", "osx-arm64", "--nologo");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW3002", result.Output);
    }

    [Fact]
    public void A_runtime_identifier_in_the_project_body_is_CFW3002_when_publishing_and_browser_wasm_in_a_build_is_CFW3003()
    {
        using var rid = FixtureProject.Create("guard4", projectAttributes: "<RuntimeIdentifier>osx-arm64</RuntimeIdentifier>");
        var publish = rid.Dotnet("publish", "-c", "Release", "--nologo");
        Assert.False(publish.Succeeded);
        Assert.Contains("error CFW3002", publish.Output);

        using var wasm = FixtureProject.Create("guard5", projectAttributes: "<RuntimeIdentifier>browser-wasm</RuntimeIdentifier>");
        var build = wasm.Dotnet("build", "--nologo");
        Assert.False(build.Succeeded);
        Assert.Contains("error CFW3003", build.Output);
    }

    [Fact]
    public void A_Worker_project_that_references_the_test_kit_is_CFW2005()
    {
        using var project = FixtureProject.Create("guard7", projectBody: "<ItemGroup><PackageReference Include=\"Cloudflare.Workers.Testing\" Version=\"0.1.0-dev.1\" /></ItemGroup>");
        var result = project.Dotnet("build", "--nologo");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW2005", result.Output);
    }

    [Fact]
    public void A_Worker_project_with_a_ProjectReference_to_the_test_kit_is_CFW2005()
    {
        using var project = FixtureProject.Create("guard8", projectBody: $"<ItemGroup><ProjectReference Include=\"{TestingProject}\" /></ItemGroup>");
        var result = project.Dotnet("build", "--nologo");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW2005", result.Output);
    }

    [Fact]
    public void A_Worker_project_that_reaches_the_test_kit_through_another_project_is_CFW2005()
    {
        using var project = FixtureProject.Create("guard9", projectBody: "<ItemGroup><ProjectReference Include=\"Lib/Lib.csproj\" /></ItemGroup>");
        Directory.CreateDirectory(project.Path_("Lib"));
        File.WriteAllText(project.Path_("Lib", "Lib.csproj"), $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>
              <ItemGroup><ProjectReference Include="{TestingProject}" /></ItemGroup>
            </Project>
            """);
        File.WriteAllText(project.Path_("Lib", "Class1.cs"), "namespace Lib; public class Class1 { }");
        var result = project.Dotnet("build", "--nologo");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW2005", result.Output);
        Assert.Contains("through another project or package", result.Output);
    }

    private static string TestingProject => Path.Combine(Repo.Root, "src", "Cloudflare.Workers.Testing", "Cloudflare.Workers.Testing.csproj");

    [Fact]
    public void A_missing_wasm_tools_workload_is_CFW2003()
    {
        using var project = FixtureProject.Create("guard6");
        var result = project.Dotnet("publish", "-c", "Release", "--nologo", "-p:CloudflareWasmToolsProbeDir=/nonexistent/packs");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW2003", result.Output);
        Assert.Contains("dotnet workload install wasm-tools", result.Output);
    }
}
