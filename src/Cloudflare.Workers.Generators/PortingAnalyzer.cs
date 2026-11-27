using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Diagnostics;

namespace Cloudflare.Workers.Generators;

/// <summary>
/// CFW0018 (US-GEN-06, a Should): the porting analyzer. An identifier that is an Azure Functions name (<c>[Function]</c>, <c>[HttpTrigger]</c>, <c>[QueueTrigger]</c>,
/// <c>[TimerTrigger]</c>, <c>FunctionContext</c>, <c>HttpRequestData</c>, <c>HttpResponseData</c>, <c>FunctionsApplication</c>) is reported with the Cloudflare name. It works
/// without the Azure packages (an unresolved identifier is matched by name); when the name does resolve, it is reported only if it comes from a Microsoft.Azure.Functions
/// namespace, so a type of the project's own with the same name is left alone. The diagnostic carries the replacement in its <c>to</c> property for the code fix.
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class PortingAnalyzer : DiagnosticAnalyzer
{
    /// <summary>The Azure names and the Cloudflare names that replace them.</summary>
    public static readonly IReadOnlyDictionary<string, string> Names = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        ["Function"] = "CloudflareWorker",
        ["HttpTrigger"] = "HttpRoute",
        ["QueueTrigger"] = "QueueConsumer",
        ["TimerTrigger"] = "CronTrigger",
        ["FunctionContext"] = "WorkerContext",
        ["HttpRequestData"] = "WorkerRequest",
        ["HttpResponseData"] = "WorkerResponse",
        ["FunctionsApplication"] = "WorkerApplication",
    };

    /// <inheritdoc/>
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = [Descriptors.AzureName];

    /// <inheritdoc/>
    public override void Initialize(AnalysisContext context)
    {
        context.EnableConcurrentExecution();
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        // CFW0018 helps when porting code TO a Worker: a Worker project only.
        context.RegisterCompilationStartAction(start =>
        {
            if (WorkerProject.IsWorker(start.Options.AnalyzerConfigOptionsProvider.GlobalOptions)) start.RegisterSyntaxNodeAction(Check, SyntaxKind.IdentifierName);
        });
    }

    private static void Check(SyntaxNodeAnalysisContext context)
    {
        var name = (IdentifierNameSyntax)context.Node;
        var text = name.Identifier.ValueText;
        if (text.EndsWith("Attribute", StringComparison.Ordinal) && text.Length > "Attribute".Length) text = text.Substring(0, text.Length - "Attribute".Length);
        if (!Names.TryGetValue(text, out var replacement)) return;
        // Only where a type or an attribute is named: not a member access target, a variable or a member of another type.
        if (name.Parent is MemberAccessExpressionSyntax access && access.Name == name) return;
        if (name.Parent is not (AttributeSyntax or QualifiedNameSyntax or ParameterSyntax or VariableDeclarationSyntax or TypeArgumentListSyntax or BaseTypeSyntax or ObjectCreationExpressionSyntax or TypeOfExpressionSyntax or CastExpressionSyntax or ArrayTypeSyntax or NullableTypeSyntax or GenericNameSyntax or MethodDeclarationSyntax or PropertyDeclarationSyntax or ArgumentSyntax or TypeConstraintSyntax or SimpleBaseTypeSyntax or MemberAccessExpressionSyntax)) return; // a member access: the name is the receiver, e.g. FunctionsApplication.CreateBuilder()
        var symbol = context.SemanticModel.GetSymbolInfo(name, context.CancellationToken);
        var resolved = symbol.Symbol ?? (symbol.CandidateSymbols.Length > 0 ? symbol.CandidateSymbols[0] : null);
        if (resolved is not null)
        {
            var ns = (resolved as INamedTypeSymbol ?? resolved.ContainingType)?.ContainingNamespace?.ToDisplayString() ?? string.Empty;
            if (!ns.StartsWith("Microsoft.Azure.Functions", StringComparison.Ordinal)) return;
        }

        var properties = ImmutableDictionary<string, string?>.Empty.Add("to", replacement);
        context.ReportDiagnostic(Diagnostic.Create(Descriptors.AzureName, name.GetLocation(), properties, $"'{name.Identifier.ValueText}' is an Azure Functions name; the Cloudflare name is '{replacement}'."));
    }
}
