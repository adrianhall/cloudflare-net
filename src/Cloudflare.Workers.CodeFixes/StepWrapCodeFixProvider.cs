using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.Composition;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CodeActions;
using Microsoft.CodeAnalysis.CodeFixes;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.CodeFixes;

/// <summary>
/// Fix for <c>CFW0002</c> (US-WF-07): wraps the non-deterministic expression in a step, so its result is stored and a replay sees the same value. The analyzer decides when the
/// expression can be stored and puts <c>fix</c> in the diagnostic's properties: <c>value</c> becomes <c>(await step.DoAsync("name", () =&gt; Task.FromResult(expr)))</c>, <c>task</c>
/// (an awaited call of a task) becomes <c>await step.DoAsync("name", () =&gt; call)</c>. The step object is the <c>WorkflowStep</c> parameter of the enclosing method (which must be
/// <c>async</c>); the name is derived from the expression and made unique within the method. Without the property, or without such a parameter, there is no fix.
/// </summary>
[ExportCodeFixProvider(LanguageNames.CSharp, Name = nameof(StepWrapCodeFixProvider)), Shared]
public sealed class StepWrapCodeFixProvider : CodeFixProvider
{
    /// <summary>The diagnostic this provider fixes.</summary>
    public const string DiagnosticId = "CFW0002";

    /// <inheritdoc/>
    public override ImmutableArray<string> FixableDiagnosticIds => [DiagnosticId];

    /// <inheritdoc/>
    public override FixAllProvider GetFixAllProvider() => WellKnownFixAllProviders.BatchFixer;

    /// <inheritdoc/>
    public override async Task RegisterCodeFixesAsync(CodeFixContext context)
    {
        var diagnostic = context.Diagnostics[0];
        if (!diagnostic.Properties.TryGetValue("fix", out var kind) || kind is null) return;
        var root = await context.Document.GetSyntaxRootAsync(context.CancellationToken).ConfigureAwait(false);
        if (root?.FindNode(diagnostic.Location.SourceSpan, getInnermostNodeForTie: true) is not ExpressionSyntax expression) return;
        if (StepParameter(expression) is null) return;
        context.RegisterCodeFix(
            CodeAction.Create("Wrap in step.DoAsync", ct => Wrap(context.Document, expression, kind, ct), equivalenceKey: DiagnosticId + ":wrap"),
            diagnostic);
    }

    private static (string StepName, MethodDeclarationSyntax Method)? StepParameter(SyntaxNode node)
    {
        var method = node.FirstAncestorOrSelf<MethodDeclarationSyntax>();
        if (method is null || !method.Modifiers.Any(SyntaxKind.AsyncKeyword)) return null;
        var parameter = method.ParameterList.Parameters.FirstOrDefault(p => p.Type?.ToString().EndsWith("WorkflowStep", StringComparison.Ordinal) == true);
        return parameter is null ? null : (parameter.Identifier.Text, method);
    }

    private static async Task<Document> Wrap(Document document, ExpressionSyntax expression, string kind, CancellationToken ct)
    {
        var root = await document.GetSyntaxRootAsync(ct).ConfigureAwait(false);
        var (step, method) = StepParameter(expression)!.Value;
        var name = UniqueName(method, BaseName(expression));
        var literal = SyntaxFactory.LiteralExpression(SyntaxKind.StringLiteralExpression, SyntaxFactory.Literal(name));
        SyntaxNode replacement;
        SyntaxNode target;
        if (kind == "task" && expression.Parent is AwaitExpressionSyntax awaited)
        {
            target = awaited;
            replacement = DoCall(step, literal, expression.WithoutTrivia()).WithTriviaFrom(awaited);
            replacement = SyntaxFactory.AwaitExpression((ExpressionSyntax)replacement).WithTriviaFrom(awaited);
        }
        else
        {
            target = expression;
            var task = SyntaxFactory.InvocationExpression(
                SyntaxFactory.ParseExpression("Task.FromResult"),
                SyntaxFactory.ArgumentList(SyntaxFactory.SingletonSeparatedList(SyntaxFactory.Argument(expression.WithoutTrivia()))));
            ExpressionSyntax wrapped = SyntaxFactory.AwaitExpression(DoCall(step, literal, task));
            replacement = NeedsParentheses(expression.Parent) ? SyntaxFactory.ParenthesizedExpression(wrapped).WithTriviaFrom(expression) : wrapped.WithTriviaFrom(expression);
        }

        return document.WithSyntaxRoot(root!.ReplaceNode(target, replacement));
    }

    private static InvocationExpressionSyntax DoCall(string step, LiteralExpressionSyntax name, ExpressionSyntax body) =>
        SyntaxFactory.InvocationExpression(
            SyntaxFactory.MemberAccessExpression(SyntaxKind.SimpleMemberAccessExpression, SyntaxFactory.IdentifierName(step), SyntaxFactory.IdentifierName("DoAsync")),
            SyntaxFactory.ArgumentList(SyntaxFactory.SeparatedList(
            [
                SyntaxFactory.Argument(name),
                SyntaxFactory.Argument(SyntaxFactory.ParenthesizedLambdaExpression(SyntaxFactory.ParameterList(), body)),
            ])));

    private static bool NeedsParentheses(SyntaxNode? parent) =>
        parent is not (EqualsValueClauseSyntax or ReturnStatementSyntax or ArrowExpressionClauseSyntax or ArgumentSyntax or ExpressionStatementSyntax or AssignmentExpressionSyntax);

    private static string BaseName(ExpressionSyntax expression)
    {
        var text = expression.ToString();
        var letters = new List<char>();
        foreach (var c in text.Split('(')[0])
        {
            if (char.IsLetterOrDigit(c) && letters.Count > 0 && char.IsUpper(c) && letters[letters.Count - 1] != '-' && char.IsLower(letters[letters.Count - 1])) letters.Add('-');
            letters.Add(char.IsLetterOrDigit(c) ? char.ToLowerInvariant(c) : '-');
        }

        var name = new string(letters.ToArray()).Trim('-');
        while (name.Contains("--")) name = name.Replace("--", "-");
        return name.Length == 0 ? "value" : name;
    }

    private static string UniqueName(MethodDeclarationSyntax method, string baseName)
    {
        var used = new HashSet<string>(method.DescendantNodes().OfType<LiteralExpressionSyntax>().Where(l => l.IsKind(SyntaxKind.StringLiteralExpression)).Select(l => l.Token.ValueText), StringComparer.Ordinal);
        if (!used.Contains(baseName)) return baseName;
        for (var i = 2; ; i++)
        {
            var candidate = baseName + "-" + i;
            if (!used.Contains(candidate)) return candidate;
        }
    }
}
