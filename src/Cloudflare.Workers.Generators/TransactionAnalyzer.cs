using System.Linq;
using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.Operations;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// CFW0013: the delegate of <c>DurableObjectStorage.TransactionSync</c> must be synchronous. An <c>async</c> lambda, a method group that returns a task and any other
/// delegate whose result is awaitable all instantiate <c>T</c> as <c>Task</c>/<c>ValueTask</c>, so the check looks at the type argument the compiler inferred.
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class TransactionAnalyzer : DiagnosticAnalyzer
{
    /// <inheritdoc/>
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = [Descriptors.AsyncTransaction];

    /// <inheritdoc/>
    public override void Initialize(AnalysisContext context)
    {
        context.EnableConcurrentExecution();
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.RegisterOperationAction(Analyze, OperationKind.Invocation);
    }

    private static void Analyze(OperationAnalysisContext context)
    {
        var invocation = (IInvocationOperation)context.Operation;
        var method = invocation.TargetMethod;
        if (method.Name != "TransactionSync" || method.TypeArguments.Length != 1) return;
        if (method.ContainingType.ToDisplayString() != "Cloudflare.Workers.DurableObjects.DurableObjectStorage") return;
        var result = method.TypeArguments[0];
        if (!IsAwaitable(result)) return;
        context.ReportDiagnostic(Diagnostic.Create(Descriptors.AsyncTransaction, invocation.Syntax.GetLocation(), result.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat)));
    }

    private static bool IsAwaitable(ITypeSymbol type)
    {
        for (var t = type; t is not null; t = t.BaseType)
        {
            if (t.GetMembers("GetAwaiter").OfType<IMethodSymbol>().Any(m => !m.IsStatic && m.Parameters.Length == 0)) return true;
        }

        return false;
    }
}
