using System.Collections.Immutable;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Diagnostics;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// CFW2012 (information, DEC-66): the Worker project builds with AOT off (<c>CloudflareAot</c> neither set to true nor to false) and declares a <c>JsonSerializerContext</c> with
/// <c>[JsonSerializable]</c>, so it uses System.Text.Json source generation, where AOT may cut the JSON CPU (S9: a 1 MiB deserialise 6 to 19 times faster) at +4 to 6 MiB of upload and about
/// 25 ms of Startup Time. It is advisory: Info only (never a warning or an error, also under <c>TreatWarningsAsErrors</c>), shown once per build at the first such attribute, and silenced by
/// <c>NoWarn=CFW2012</c> or <c>CloudflareAotHint=false</c>. The syntax-level trigger is a proxy: the build cannot know payload sizes.
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class AotHintAnalyzer : DiagnosticAnalyzer
{
    private const string SerializableAttribute = "System.Text.Json.Serialization.JsonSerializableAttribute";

    /// <inheritdoc/>
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = [Descriptors.AotHint];

    /// <inheritdoc/>
    public override void Initialize(AnalysisContext context)
    {
        context.EnableConcurrentExecution();
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.RegisterCompilationStartAction(start =>
        {
            var options = start.Options.AnalyzerConfigOptionsProvider.GlobalOptions;
            if (!WorkerProject.IsWorker(options)) return;
            if (options.TryGetValue("build_property.CloudflareAotSpecified", out var specified) && string.Equals(specified, "true", System.StringComparison.OrdinalIgnoreCase)) return;
            if (options.TryGetValue("build_property.CloudflareAotHint", out var hint) && string.Equals(hint, "false", System.StringComparison.OrdinalIgnoreCase)) return;
            var reported = 0;
            start.RegisterSymbolAction(symbolContext =>
            {
                foreach (var attribute in symbolContext.Symbol.GetAttributes())
                {
                    if (attribute.AttributeClass?.ToDisplayString() != SerializableAttribute) continue;
                    if (Interlocked.Exchange(ref reported, 1) == 1) return;
                    symbolContext.ReportDiagnostic(Diagnostic.Create(
                        Descriptors.AotHint,
                        attribute.ApplicationSyntaxReference?.GetSyntax(symbolContext.CancellationToken).GetLocation() ?? symbolContext.Symbol.Locations[0],
                        "This project uses System.Text.Json source generation and builds without AOT. AOT may reduce JSON CPU (S9: a 1 MiB deserialise was 6 to 19 times faster) at about 4 to 6 MiB more upload and about 25 ms more Startup Time; turn it on with <CloudflareAot>true</CloudflareAot> (or dotnet new cfworker --aot) and measure. Silence this hint with NoWarn=CFW2012 or <CloudflareAotHint>false</CloudflareAotHint>."));
                    return;
                }
            }, SymbolKind.NamedType);
        });
    }
}
