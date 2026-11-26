using System.Text;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>
/// A throw-away project under artifacts/sdk-tests that models a user project: its own global.json (SDK pin), nuget.config (local feed only, so
/// restore is offline) and empty Directory.Build.props/Directory.Packages.props so the repo's own settings do not leak in.
/// </summary>
internal sealed class FixtureProject : IDisposable
{
    private FixtureProject(string directory) => Directory = directory;

    internal string Directory { get; }

    internal string ProjectFile => Path.Combine(Directory, "Fixture.csproj");

    internal static FixtureProject Create(string name, string projectBody = "", bool withHandlers = true, string? extraSource = null, string? projectAttributes = null)
    {
        Repo.RequirePackedSdk();
        var directory = Path.Combine(Repo.Root, "artifacts", "sdk-tests", $"{name}-{Guid.NewGuid():N}"[..Math.Min(40, name.Length + 9)]);
        System.IO.Directory.CreateDirectory(directory);
        File.WriteAllText(Path.Combine(directory, "global.json"), $$"""
            { "sdk": { "version": "11.0.100", "rollForward": "latestFeature" },
              "msbuild-sdks": { "Cloudflare.Workers.Sdk": "{{Repo.Version}}" } }
            """);
        File.WriteAllText(Path.Combine(directory, "nuget.config"), $"""
            <?xml version="1.0" encoding="utf-8"?>
            <configuration>
              <packageSources>
                <clear />
                <add key="cloudflare-local" value="{Repo.Feed}" />
              </packageSources>
              <config>
                <add key="globalPackagesFolder" value="{Repo.NuGetCache}" />
              </config>
            </configuration>
            """);
        File.WriteAllText(Path.Combine(directory, "Directory.Build.props"), "<Project />");
        File.WriteAllText(Path.Combine(directory, "Directory.Packages.props"), "<Project><PropertyGroup><ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally></PropertyGroup></Project>");
        File.WriteAllText(Path.Combine(directory, "Fixture.csproj"), $"""
            <Project Sdk="Cloudflare.Workers.Sdk">
              <PropertyGroup>
                <TargetFramework>net11.0</TargetFramework>
                {projectAttributes}
              </PropertyGroup>
              {projectBody}
            </Project>
            """);
        File.WriteAllText(Path.Combine(directory, "Program.cs"), "using Cloudflare.Workers;\nWorkerApplication.CreateBuilder(args).Build().Run();\n");
        if (withHandlers)
        {
            File.WriteAllText(Path.Combine(directory, "Handlers.cs"), """
                using System.Net;
                using Cloudflare.Workers;
                public class Handlers
                {
                    [CloudflareWorker("Hello")]
                    public WorkerResponse Hello([HttpRoute("GET", "hello/{name}")] WorkerRequest req, string name)
                    {
                        var res = req.CreateResponse(HttpStatusCode.OK);
                        res.WriteString("Hello, " + name + "!");
                        return res;
                    }

                    [CloudflareWorker("Delay")]
                    public async Task<WorkerResponse> Delay([HttpRoute("GET", "delay/{ms:int}")] WorkerRequest req, int ms)
                    {
                        await Task.Delay(ms);
                        return req.CreateResponse(HttpStatusCode.OK);
                    }
                }
                """);
        }

        if (extraSource is not null) File.WriteAllText(Path.Combine(directory, "Extra.cs"), extraSource);
        return new FixtureProject(directory);
    }

    internal ProcessRunner.Result Dotnet(params string[] args) => Dotnet(null, args);

    internal ProcessRunner.Result Dotnet(IDictionary<string, string?>? environment, params string[] args) =>
        ProcessRunner.Run("dotnet", args, Directory, Repo.DotnetTimeout, environment);

    internal string Path_(params string[] parts) => Path.Combine([Directory, .. parts]);

    public void Dispose()
    {
        try
        {
            // Only the directory this fixture created (a named path under artifacts/sdk-tests).
            if (Directory.Contains($"{Path.DirectorySeparatorChar}sdk-tests{Path.DirectorySeparatorChar}", StringComparison.Ordinal)) System.IO.Directory.Delete(Directory, recursive: true);
        }
        catch (IOException)
        {
            // best effort; artifacts/ is git-ignored
        }
    }

    internal static string HashTree(string root)
    {
        var sb = new StringBuilder();
        foreach (var file in System.IO.Directory.GetFiles(root, "*", SearchOption.AllDirectories).OrderBy(f => f, StringComparer.Ordinal))
        {
            sb.Append(Path.GetRelativePath(root, file)).Append(' ').AppendLine(Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(file))));
        }

        return sb.ToString();
    }
}
