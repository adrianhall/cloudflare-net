using Xunit;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>
/// MT-SCOPE (DX round): which project gets <c>build_property.CloudflareWorkerProject</c> and the Worker-only analyzer rules. One solution-like folder with a Worker project (the SDK), a
/// test project that references it and a class library with handlers (both plain <c>Microsoft.NET.Sdk</c> projects that reference the <c>Cloudflare.Workers</c> package), built for real against
/// the packed packages. The assertions read the <c>GeneratedMSBuildEditorConfig</c> the compiler is given and the diagnostics that come out.
/// </summary>
[Collection("process-heavy")]
[Trait("Suite", "MT-SCOPE")]
public class ScopingTests : IDisposable
{
    // The blocking wait (CFW0007, an error in a Worker project) and a reflection JsonSerializer call (CFW0006's Worker-only part) sit in files that every project can include.
    private const string Blocking = """
        using System.Text.Json;
        using System.Threading.Tasks;
        public static class Blocking
        {
            public static int Wait(Task<int> t) => t.Result;
            public static string Reflect(object o) => JsonSerializer.Serialize(o);
        }
        """;

    private readonly string _root;

    public ScopingTests()
    {
        Repo.RequirePackedSdk();
        _root = Path.Combine(Repo.Root, "artifacts", "sdk-tests", $"scope-{Guid.NewGuid():N}"[..14]);
        Directory.CreateDirectory(_root);
        File.WriteAllText(Path.Combine(_root, "global.json"), $$"""
            { "sdk": { "version": "11.0.100", "rollForward": "latestFeature" }, "msbuild-sdks": { "Cloudflare.Workers.Sdk": "{{Repo.Version}}" } }
            """);
        File.WriteAllText(Path.Combine(_root, "nuget.config"), $"""
            <?xml version="1.0" encoding="utf-8"?>
            <configuration>
              <packageSources><clear /><add key="cloudflare-local" value="{Repo.Feed}" /></packageSources>
              <config><add key="globalPackagesFolder" value="{Repo.NuGetCache}" /></config>
            </configuration>
            """);
        File.WriteAllText(Path.Combine(_root, "Directory.Build.props"), "<Project />");
        File.WriteAllText(Path.Combine(_root, "Directory.Packages.props"), "<Project><PropertyGroup><ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally></PropertyGroup></Project>");
        Write("extra/Blocking.cs", Blocking);
        Write("extra/Uncovered.cs", """
            using Cloudflare.Workers;
            public sealed record Uncovered(int X);
            public class UncoveredHandler
            {
                [CloudflareWorker("Uncovered")] public Uncovered Get([HttpRoute("GET", "uncovered")] WorkerRequest r) => new(1);
            }
            """);
        // The Worker: the SDK, one handler; the blocking file only when asked for (-p:WithBlocking=true).
        Write("worker/Worker.csproj", """
            <Project Sdk="Cloudflare.Workers.Sdk">
              <PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup>
              <ItemGroup><Compile Include="../extra/Blocking.cs" Condition="'$(WithBlocking)' == 'true'" /></ItemGroup>
            </Project>
            """);
        Write("worker/Program.cs", "using Cloudflare.Workers;\nWorkerApplication.CreateBuilder(args).Build().Run();\n");
        Write("worker/Handlers.cs", """
            using System.Net;
            using Cloudflare.Workers;
            public class Handlers
            {
                [CloudflareWorker("Hello")] public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name) { var r = req.CreateResponse(HttpStatusCode.OK); r.WriteString("Hello, " + name); return r; }
            }
            """);
        // The test project: references the Worker and the runtime package, and contains the blocking code on purpose.
        Write("tests/Tests.csproj", $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>net11.0</TargetFramework><Nullable>enable</Nullable><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>
              <ItemGroup>
                <PackageReference Include="Cloudflare.Workers" Version="{Repo.Version}" />
                <ProjectReference Include="../worker/Worker.csproj" />
                <Compile Include="../extra/Blocking.cs" />
              </ItemGroup>
            </Project>
            """);
        Write("tests/Placeholder.cs", "public class Placeholder { }\n");
        // The class library with handlers: a clean handler, the blocking code, and (-p:WithUncovered=true) a handler whose return type no JsonSerializerContext covers.
        Write("lib/Lib.csproj", $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>net11.0</TargetFramework><Nullable>enable</Nullable><ImplicitUsings>enable</ImplicitUsings></PropertyGroup>
              <ItemGroup>
                <PackageReference Include="Cloudflare.Workers" Version="{Repo.Version}" />
                <Compile Include="../extra/Blocking.cs" />
                <Compile Include="../extra/Uncovered.cs" Condition="'$(WithUncovered)' == 'true'" />
              </ItemGroup>
            </Project>
            """);
        Write("lib/LibHandlers.cs", """
            using System.Net;
            using Cloudflare.Workers;
            public class LibHandlers
            {
                [CloudflareWorker("LibHello")] public WorkerResponse Hello([HttpRoute("GET", "lib")] WorkerRequest req) => req.CreateResponse(HttpStatusCode.OK);
            }
            """);
    }

    public void Dispose()
    {
        try
        {
            if (_root.Contains($"{Path.DirectorySeparatorChar}sdk-tests{Path.DirectorySeparatorChar}", StringComparison.Ordinal)) Directory.Delete(_root, recursive: true);
        }
        catch (IOException)
        {
            // best effort; artifacts/ is git-ignored
        }
    }

    private void Write(string relative, string text)
    {
        var path = Path.Combine(_root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, text);
    }

    private ProcessRunner.Result Build(string project, params string[] extra) =>
        ProcessRunner.Run("dotnet", ["build", Path.Combine(_root, project), "--nologo", .. extra], _root, Repo.DotnetTimeout);

    private string GeneratedEditorConfig(string projectDirectory, string name)
    {
        var file = Directory.GetFiles(Path.Combine(_root, projectDirectory, "obj"), $"{name}.GeneratedMSBuildEditorConfig.editorconfig", SearchOption.AllDirectories).Single();
        return File.ReadAllText(file);
    }

    [Fact]
    public void The_property_reaches_the_compiler_only_for_the_Worker_project()
    {
        var worker = Build("worker/Worker.csproj");
        Assert.True(worker.Succeeded, worker.Output);
        var tests = Build("tests/Tests.csproj");
        Assert.True(tests.Succeeded, tests.Output);
        var lib = Build("lib/Lib.csproj");
        Assert.True(lib.Succeeded, lib.Output);

        Assert.Contains("build_property.CloudflareWorkerProject = true", GeneratedEditorConfig("worker", "Worker"));
        var testsConfig = GeneratedEditorConfig("tests", "Tests");
        var libConfig = GeneratedEditorConfig("lib", "Lib");
        // The package makes the property visible everywhere (an empty value); only the Worker project has it set.
        Assert.DoesNotContain("build_property.CloudflareWorkerProject = true", testsConfig);
        Assert.DoesNotContain("build_property.CloudflareWorkerProject = true", libConfig);
        Assert.Contains("build_property.CloudflareWorkerProject = ", testsConfig);
        Assert.Contains("build_property.CloudflareWorkerProject = ", libConfig);
        // The files are real: the compiler-visible properties of the package are there (the test project reaches the package through its own reference).
        Assert.Contains("build_property.", testsConfig);
        Assert.Contains("build_property.", libConfig);
    }

    [Fact]
    public void The_Worker_only_rules_fire_in_the_Worker_project_and_not_in_the_test_project_or_the_library()
    {
        // Tests and Lib contain a blocking wait (CFW0007, an error in a Worker project) and a reflection JsonSerializer call: they build, without a CFW error.
        var tests = Build("tests/Tests.csproj");
        Assert.True(tests.Succeeded, tests.Output);
        Assert.DoesNotContain("CFW0007", tests.Output);
        Assert.DoesNotContain("CFW0006", tests.Output);
        var lib = Build("lib/Lib.csproj");
        Assert.True(lib.Succeeded, lib.Output);
        Assert.DoesNotContain("CFW0007", lib.Output);
        Assert.DoesNotContain("CFW0006", lib.Output);
        // The same code in the Worker project fails the build.
        var worker = Build("worker/Worker.csproj", "-p:WithBlocking=true");
        Assert.False(worker.Succeeded, worker.Output);
        Assert.Contains("error CFW0007", worker.Output);
        Assert.Contains("error CFW0006", worker.Output); // the reflection call
    }

    [Fact]
    public void A_class_library_with_handlers_gets_CFW0021_and_still_gets_the_uncovered_type_error_of_CFW0006()
    {
        var sarif = Path.Combine(_root, "lib.sarif");
        var info = Build("lib/Lib.csproj", $"-p:ErrorLog={sarif}");
        Assert.True(info.Succeeded, info.Output);
        var log = File.ReadAllText(sarif);
        Assert.Contains("\"CFW0021\"", log);
        Assert.Contains("<CloudflareWorkerProject>true</CloudflareWorkerProject>", log.Replace("\\u003C", "<").Replace("\\u003E", ">"));
        Assert.DoesNotContain("\"CFW0007\"", log);

        var uncovered = Build("lib/Lib.csproj", "-p:WithUncovered=true");
        Assert.False(uncovered.Succeeded, uncovered.Output);
        Assert.Contains("error CFW0006", uncovered.Output);
        Assert.Contains("Uncovered is not in a JsonSerializerContext", uncovered.Output);
    }

    [Fact]
    public void A_class_library_that_opts_in_gets_the_Worker_only_rules_and_no_CFW0021()
    {
        var sarif = Path.Combine(_root, "optin.sarif");
        var result = Build("lib/Lib.csproj", "-p:CloudflareWorkerProject=true", $"-p:ErrorLog={sarif}");
        Assert.False(result.Succeeded, result.Output); // the blocking wait is now an error
        Assert.Contains("error CFW0007", result.Output);
        Assert.DoesNotContain("\"CFW0021\"", File.ReadAllText(sarif));
        Assert.Contains("build_property.CloudflareWorkerProject = true", GeneratedEditorConfig("lib", "Lib"));
    }
}
