using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

[Collection("process-heavy")]
[Trait("Suite", "MT-SDK-BUILD")]
public class BuildTests
{
    [Fact]
    public void A_minimal_project_restores_offline_from_the_local_feed_and_builds_on_the_host()
    {
        using var project = FixtureProject.Create("build");
        var result = project.Dotnet("build", "--nologo");
        Assert.True(result.Succeeded, result.Output);
        Assert.Contains("Build succeeded", result.Output);
        var assets = File.ReadAllText(project.Path_("obj", "project.assets.json"));
        // The implicit PackageReference to Cloudflare.Workers (DEC-26), same version as the SDK.
        Assert.Contains($"Cloudflare.Workers/{Repo.Version}", assets);
        // A normal host build: not browser-wasm.
        Assert.DoesNotContain("browser-wasm", assets);
        Assert.NotEmpty(System.IO.Directory.GetFiles(project.Path_("bin", "Debug"), "Fixture.dll", SearchOption.AllDirectories));
    }

    [Fact]
    public void The_generator_ships_with_the_implicit_reference_and_writes_the_manifest_file()
    {
        using var project = FixtureProject.Create("manifest");
        var result = project.Dotnet("build", "--nologo");
        Assert.True(result.Succeeded, result.Output);
        var manifest = System.IO.Directory.GetFiles(project.Path_("obj"), "CloudflareManifest.g.cs", SearchOption.AllDirectories).Single();
        var text = File.ReadAllText(manifest);
        Assert.Contains("/*cfw-manifest-start*/", text);
        Assert.Contains("\"name\":\"Hello\"", text);
        Assert.Contains("\"route\":\"delay/{ms:int}\"", text);
    }

    [Fact]
    public void Version_skew_between_sdk_and_library_is_CFW2006()
    {
        using var project = FixtureProject.Create("skew", $"<ItemGroup><PackageReference Include=\"Cloudflare.Workers\" Version=\"{Repo.Version}\" /></ItemGroup>");
        var result = project.Dotnet("build", "--nologo", "-p:CloudflareSdkVersion=9.9.9");
        Assert.False(result.Succeeded);
        Assert.Contains("error CFW2006", result.Output);
        Assert.Contains("9.9.9", result.Output);
    }

    [Fact]
    public void A_plain_build_without_node_warns_CFW2007_and_still_builds()
    {
        using var project = FixtureProject.Create("nonode");
        var result = project.Dotnet("build", "--nologo", "-p:CloudflareNodePath=/nonexistent/node");
        Assert.True(result.Succeeded, result.Output);
        Assert.Contains("warning CFW2007", result.Output);
        Assert.False(File.Exists(project.Path_("cloudflare.dotnet.ts")));
    }

    [Fact]
    public void A_build_writes_the_config_fragment_in_the_project_root()
    {
        using var project = FixtureProject.Create("fragment");
        Assert.True(project.Dotnet("build", "--nologo").Succeeded);
        var fragment = File.ReadAllText(project.Path_("cloudflare.dotnet.ts"));
        Assert.Contains("entrypoint: \"./bin/worker/worker.mjs\"", fragment);
        Assert.Contains("env: (_worker: string)", fragment);
    }
}

[Collection("process-heavy")]
[Trait("Suite", "MT-CONFIG-VERIFY")]
public class ConfigVerifyTests
{
    [Fact]
    public void A_stale_committed_fragment_is_CFW2009_when_verification_is_on_and_a_normal_build_rewrites_it()
    {
        using var project = FixtureProject.Create("verify");
        Assert.True(project.Dotnet("build", "--nologo").Succeeded);
        var fragmentPath = project.Path_("cloudflare.dotnet.ts");
        var fresh = File.ReadAllText(fragmentPath);

        // Up to date: verification passes and writes nothing.
        var ok = project.Dotnet("build", "--nologo", "-p:CloudflareVerifyGeneratedConfig=true", "-p:Configuration=Release");
        Assert.True(ok.Succeeded, ok.Output);
        Assert.Equal(fresh, File.ReadAllText(fragmentPath));

        File.WriteAllText(fragmentPath, fresh.Replace("entrypoint", "entrypoint_stale"));
        var stale = project.Dotnet("build", "--nologo", "-p:CloudflareVerifyGeneratedConfig=true", "-p:Configuration=Release");
        Assert.False(stale.Succeeded);
        Assert.Contains("error CFW2009", stale.Output);
        Assert.Contains("entrypoint_stale", File.ReadAllText(fragmentPath)); // verification never writes

        // CI=true turns verification on without the property.
        var ci = project.Dotnet(new Dictionary<string, string?> { ["CI"] = "true" }, "build", "--nologo");
        Assert.Contains("error CFW2009", ci.Output);

        // A local build regenerates it, byte for byte.
        Assert.True(project.Dotnet("build", "--nologo", "-p:Configuration=Release").Succeeded);
        Assert.Equal(fresh, File.ReadAllText(fragmentPath));
    }
}
