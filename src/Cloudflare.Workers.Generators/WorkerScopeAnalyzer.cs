using System.Collections.Immutable;
using System.Threading;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Diagnostics;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// CFW0021 (information): the compilation declares SDK handlers, Durable Objects or Workflows but is not a Worker project (<c>CloudflareWorkerProject</c> is not true), so the
/// Worker-only rules (CFW0006 reflection check, 0007, 0008, 0014, 0015, 0016, 0018) are not reported for this code. That is the case of a class library that a Worker references;
/// the message names the property that opts in. Reported once per compilation, at the first such attribute.
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class WorkerScopeAnalyzer : DiagnosticAnalyzer
{
    private const string HandlerAttribute = "Cloudflare.Workers.CloudflareWorkerAttribute";

    /// <inheritdoc/>
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = [Descriptors.NotWorkerProject];

    /// <inheritdoc/>
    public override void Initialize(AnalysisContext context)
    {
        context.EnableConcurrentExecution();
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.RegisterCompilationStartAction(start =>
        {
            if (WorkerProject.IsWorker(start.Options.AnalyzerConfigOptionsProvider.GlobalOptions)) return;
            var reported = 0;
            start.RegisterSymbolAction(symbolContext =>
            {
                foreach (var attribute in symbolContext.Symbol.GetAttributes())
                {
                    var name = attribute.AttributeClass?.ToDisplayString();
                    var what = name == HandlerAttribute ? "a [CloudflareWorker] handler" : name == DurableObjectGenerator.AttributeName ? "a [DurableObject] class" : name == WorkflowGenerator.AttributeName ? "a [Workflow] class" : null;
                    if (what is null || Interlocked.Exchange(ref reported, 1) == 1) continue;
                    symbolContext.ReportDiagnostic(Diagnostic.Create(Descriptors.NotWorkerProject, attribute.ApplicationSyntaxReference?.GetSyntax(symbolContext.CancellationToken).GetLocation() ?? symbolContext.Symbol.Locations[0],
                        $"This project declares {what} but is not a Worker project, so the Worker-only rules (CFW0006 reflection check, CFW0007, CFW0008, CFW0014, CFW0015, CFW0016, CFW0018) are not reported for it. If it is part of the Worker (a class library the Worker references, for example), set <CloudflareWorkerProject>true</CloudflareWorkerProject> in its project file; Cloudflare.Workers.Sdk sets it in the Worker project itself."));
                }
            }, SymbolKind.Method, SymbolKind.NamedType);
        });
    }
}
