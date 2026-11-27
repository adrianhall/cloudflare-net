using System.Collections.Immutable;
using System.Reflection;
using Cloudflare.Workers.Generators;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;

namespace Cloudflare.Workers.Generators.Tests;

internal static class GeneratorHarness
{
    private static readonly Lazy<ImmutableArray<MetadataReference>> s_references = new(() =>
    {
        // The running runtime's implementation assemblies are enough to compile against.
        var trusted = ((string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES"))!.Split(Path.PathSeparator);
        var refs = trusted.Select(p => (MetadataReference)MetadataReference.CreateFromFile(p)).ToList();
        refs.Add(MetadataReference.CreateFromFile(typeof(CloudflareWorkerAttribute).Assembly.Location));
        return [.. refs];
    });

    internal static ImmutableArray<MetadataReference> References => s_references.Value;

    internal static CSharpCompilation Compile(params string[] sources) =>
        CSharpCompilation.Create(
            "TestWorker",
            sources.Select((s, i) => CSharpSyntaxTree.ParseText(s, new CSharpParseOptions(LanguageVersion.Preview), path: $"Source{i}.cs")),
            s_references.Value,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, nullableContextOptions: NullableContextOptions.Enable));

    internal static GeneratorDriver CreateDriver(bool track = false) =>
        CSharpGeneratorDriver.Create(
            generators: [new HandlerGenerator().AsSourceGenerator(), new ManifestGenerator().AsSourceGenerator(), new EnvGenerator().AsSourceGenerator(), new ProgramGenerator().AsSourceGenerator(), new D1RowGenerator().AsSourceGenerator(), new JsonContextGenerator().AsSourceGenerator(), new DurableObjectGenerator().AsSourceGenerator(), new WorkflowGenerator().AsSourceGenerator()],
            driverOptions: new GeneratorDriverOptions(IncrementalGeneratorOutputKind.None, trackIncrementalGeneratorSteps: track),
            parseOptions: new CSharpParseOptions(LanguageVersion.Preview));

    internal sealed record Result(GeneratorDriverRunResult Run, Compilation Output, ImmutableArray<Diagnostic> Diagnostics);

    internal static Result Run(params string[] sources)
    {
        var compilation = Compile(sources);
        var driver = CreateDriver().RunGeneratorsAndUpdateCompilation(compilation, out var output, out var diagnostics);
        return new Result(driver.GetRunResult(), output, diagnostics);
    }

    internal static string Generated(Result result, string hintName) =>
        result.Run.Results.SelectMany(r => r.GeneratedSources).Single(s => s.HintName == hintName).SourceText.ToString();

    internal static string[] GeneratorErrorIds(Result result) =>
        result.Diagnostics.Where(d => d.Severity == DiagnosticSeverity.Error && d.Id.StartsWith("CFW", StringComparison.Ordinal)).Select(d => d.Id).OrderBy(x => x, StringComparer.Ordinal).ToArray();

    internal static string DescribeErrors(Result result) =>
        string.Join("\n", result.Diagnostics.Where(d => d.Severity == DiagnosticSeverity.Error && d.Id.StartsWith("CFW", StringComparison.Ordinal)).Select(d => d.ToString()));

    internal static string[] DiagnosticIds(Result result, DiagnosticSeverity? severity = null) =>
        result.Diagnostics.Where(d => d.Id.StartsWith("CFW", StringComparison.Ordinal) && (severity is null || d.Severity == severity)).Select(d => d.Id).OrderBy(x => x, StringComparer.Ordinal).ToArray();

    internal static bool Has(Result result, string hintName) => result.Run.Results.SelectMany(r => r.GeneratedSources).Any(s => s.HintName == hintName);

    /// <summary>Compiles the generator output and returns the compile errors and warnings (there must be none).</summary>
    internal static string[] CompileProblems(Result result) =>
        result.Output.GetDiagnostics().Where(d => d.Severity >= DiagnosticSeverity.Warning && !d.Id.StartsWith("CFW", StringComparison.Ordinal) && d.Id != "CS9113").Select(d => d.ToString()).ToArray();

    /// <summary>Compares text with a checked-in snapshot; set CFW_UPDATE_SNAPSHOTS=1 to rewrite it.</summary>
    internal static void MatchSnapshot(string name, string actual)
    {
        var normalized = actual.Replace("\r\n", "\n");
        var sourcePath = Path.Combine(FindProjectDirectory(), "Snapshots", name + ".verified.txt");
        if (Environment.GetEnvironmentVariable("CFW_UPDATE_SNAPSHOTS") == "1")
        {
            File.WriteAllText(sourcePath, normalized);
            return;
        }

        Assert.True(File.Exists(sourcePath), $"Missing snapshot {sourcePath}; run with CFW_UPDATE_SNAPSHOTS=1 to create it.");
        Assert.Equal(File.ReadAllText(sourcePath).Replace("\r\n", "\n"), normalized);
    }

    private static string FindProjectDirectory()
    {
        var dir = AppContext.BaseDirectory;
        while (dir is not null && !File.Exists(Path.Combine(dir, "Cloudflare.Workers.Generators.Tests.csproj"))) dir = Path.GetDirectoryName(dir);
        return dir ?? throw new InvalidOperationException("Cannot find the test project directory.");
    }

    internal static string Describe(Assembly assembly) => assembly.GetName().Name ?? "";
}
