using System.Text.RegularExpressions;

namespace Cloudflare.Workers.Sdk.IntegrationTests;

/// <summary>Paths and versions of the repository under test.</summary>
internal static partial class Repo
{
    internal static string Root { get; } = FindRoot();

    internal static string Version { get; } = VersionRegex().Match(File.ReadAllText(Path.Combine(Root, "Directory.Build.props"))).Groups[1].Value;

    internal static string Feed => Path.Combine(Root, "artifacts", "packages");

    internal static string NuGetCache => Path.Combine(Root, "artifacts", "nuget-cache");

    internal static string Tools => Path.Combine(Root, "src", "Cloudflare.Workers.Sdk", "tools");

    internal static string Sample => Path.Combine(Root, "samples", "HelloWorker");

    internal static TimeSpan DotnetTimeout { get; } = TimeSpan.FromMinutes(8);

    /// <summary>The packed SDK must exist: eng/ci.mjs and `node eng/pack.mjs` produce it.</summary>
    internal static void RequirePackedSdk()
    {
        var sdk = Path.Combine(Feed, $"Cloudflare.Workers.Sdk.{Version}.nupkg");
        if (!File.Exists(sdk)) throw new InvalidOperationException($"{sdk} is missing. Run `node eng/pack.mjs` first.");
    }

    private static string FindRoot()
    {
        var dir = AppContext.BaseDirectory;
        while (dir is not null && !File.Exists(Path.Combine(dir, "Cloudflare.Workers.slnx"))) dir = Path.GetDirectoryName(dir);
        return dir ?? throw new InvalidOperationException("Cannot find the repository root (Cloudflare.Workers.slnx).");
    }

    [GeneratedRegex("<CloudflareWorkersVersion>([^<]+)<")]
    private static partial Regex VersionRegex();
}
