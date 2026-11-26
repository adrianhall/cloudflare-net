using System.Collections.Immutable;
using System.Composition;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CodeActions;
using Microsoft.CodeAnalysis.CodeFixes;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace Cloudflare.Workers.CodeFixes;

/// <summary>
/// Fix for <c>CFW0004</c> (US-TRG-01): replaces the cron string literal with its 5-field equivalent. The generator that reports the diagnostic decides when an exact
/// equivalent exists and puts it in the diagnostic's properties (<c>fix</c>, <c>title</c>): a 6-field NCRONTAB expression whose seconds field is <c>0</c> loses that field
/// ("Remove the seconds field"), and the macros the platform does not accept (<c>@daily</c>, <c>@hourly</c>, …) become their 5-field spelling. Without a property there is no fix.
/// </summary>
[ExportCodeFixProvider(LanguageNames.CSharp, Name = nameof(CronCodeFixProvider)), Shared]
public sealed class CronCodeFixProvider : CodeFixProvider
{
    /// <summary>The diagnostic this provider fixes.</summary>
    public const string DiagnosticId = "CFW0004";

    /// <inheritdoc/>
    public override ImmutableArray<string> FixableDiagnosticIds => [DiagnosticId];

    /// <inheritdoc/>
    public override FixAllProvider GetFixAllProvider() => WellKnownFixAllProviders.BatchFixer;

    /// <inheritdoc/>
    public override async Task RegisterCodeFixesAsync(CodeFixContext context)
    {
        var diagnostic = context.Diagnostics[0];
        if (!diagnostic.Properties.TryGetValue("fix", out var fixedValue) || fixedValue is null) return;
        diagnostic.Properties.TryGetValue("title", out var title);
        var root = await context.Document.GetSyntaxRootAsync(context.CancellationToken).ConfigureAwait(false);
        if (root?.FindNode(diagnostic.Location.SourceSpan, getInnermostNodeForTie: true) is not LiteralExpressionSyntax literal || !literal.IsKind(SyntaxKind.StringLiteralExpression)) return;
        context.RegisterCodeFix(
            CodeAction.Create(title ?? "Use the 5-field expression", ct => Replace(context.Document, literal, fixedValue, ct), equivalenceKey: DiagnosticId + ":" + fixedValue),
            diagnostic);
    }

    private static async Task<Document> Replace(Document document, LiteralExpressionSyntax literal, string fixedValue, CancellationToken ct)
    {
        var root = await document.GetSyntaxRootAsync(ct).ConfigureAwait(false);
        var replacement = SyntaxFactory.LiteralExpression(SyntaxKind.StringLiteralExpression, SyntaxFactory.Literal(fixedValue)).WithTriviaFrom(literal);
        return document.WithSyntaxRoot(root!.ReplaceNode(literal, replacement));
    }
}
